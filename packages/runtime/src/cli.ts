/**
 * CLI implementation for `capnp-ts`: `encode`, `decode`, `convert`, and `eval`.
 *
 * Supports all seven `capnp convert` formats (`binary`, `packed`, `flat`,
 * `flat-packed`, `canonical`, `text`, `json`) in every direction, multi-message
 * streams, precompiled `.cgr.bin` schemas, and `.capnp` source schemas via
 * `capnp compile -o-`.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { MessageBuilder } from "./builder.ts";
import { canonicalize, isCanonical, messageFromRawSegment } from "./canonical.ts";
import {
  ArraySource,
  FdSource,
  InputQueue,
  readJsonMessages,
  readRecoveringStream,
  readTextMessages,
  writeFdSync,
} from "./cli-stream.ts";
import { deepCopyPtrToSlot } from "./copy.ts";
import { readFlatPackedWords } from "./flat-packed.ts";
import {
  DynamicStruct,
  DynamicStructReader,
  DynamicValue,
  DynamicValueReader,
  DynamicValueType,
  initDynamicRoot,
  setDynamicRoot,
} from "./dynamic.ts";
import { loadU32 } from "./endian.ts";
import { CapnpError, MAX_SEGMENTS, PtrKind, WORD_BYTES, assertCapnp } from "./kinds.ts";
import {
  decodeJson,
  encodeJsonBytes,
  type JsonAnnotationMode,
} from "./json.ts";
import { Message, Ptr, type RecoverableReadError } from "./message.ts";
import { copyPointerError } from "./recover.ts";
import { pack, readPackedFrame } from "./packed.ts";
import { SchemaLoader, StructSchema, Type } from "./schema.ts";
import {
  encodeTextBytes,
  TextCodec,
  TextFatalError,
  type TextInputError,
} from "./text.ts";

export type WireFormat =
  | "binary"
  | "packed"
  | "flat"
  | "flat-packed"
  | "canonical"
  | "text"
  | "json";

/** `capnp` lifts the traversal and nesting limits, being a debug tool. */
const CLI_READ_LIMITS = { traversalWords: Infinity, depthLimit: Infinity };

/** Most words a packed input may unpack to. `capnp` lifts the limit; this keeps memory bounded. */
const CLI_MAX_PACKED_WORDS = 1_073_741_824;

const VALID_FORMATS = new Set<string>([
  "binary",
  "packed",
  "flat",
  "flat-packed",
  "canonical",
  "text",
  "json",
]);

export function parseWireFormat(name: string): WireFormat | null {
  return VALID_FORMATS.has(name) ? (name as WireFormat) : null;
}

export function formatNeedsSchema(fmt: WireFormat): boolean {
  return fmt === "text" || fmt === "json";
}

const UTF8_ENC = new TextEncoder();

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Split a concatenated stream of framed Cap'n Proto binary messages into
 * individual `Message` readers.
 */
export function splitFramedMessages(input: Uint8Array): Message[] {
  return Array.from(iterateFramedMessages(input));
}

/** Like `splitFramedMessages`, but each frame is checked only when it is reached. */
function* iterateFramedMessages(input: Uint8Array): Generator<Message> {
  let offset = 0;
  while (offset < input.byteLength) {
    assertCapnp(
      input.byteLength - offset >= 8,
      "FRAMING",
      "truncated message stream header",
    );
    const nsegs = loadU32(input, offset) + 1;
    assertCapnp(
      nsegs > 0 && nsegs <= MAX_SEGMENTS,
      "FRAMING",
      `bad segment count ${nsegs}`,
    );
    let tableBytes = 4 + 4 * nsegs;
    if (tableBytes % 8 !== 0) tableBytes += 4;
    assertCapnp(
      offset + tableBytes <= input.byteLength,
      "FRAMING",
      "truncated segment table in stream",
    );
    let bodyWords = 0;
    for (let i = 0; i < nsegs; i++) {
      bodyWords += loadU32(input, offset + 4 + 4 * i);
    }
    const frameBytes = tableBytes + bodyWords * WORD_BYTES;
    assertCapnp(
      offset + frameBytes <= input.byteLength,
      "FRAMING",
      "truncated segment body in stream",
    );
    // `capnp` reads streams with `InputStreamMessageReader`, which caps a
    // frame at 511 segments.
    yield Message.fromFlat(input.subarray(offset, offset + frameBytes), {
      ...CLI_READ_LIMITS,
      maxSegments: 511,
    });
    offset += frameBytes;
  }
}

const NO_ROOT_POINTER =
  "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.";

/**
 * Most zero bytes a binary or packed frame may add past what the input can
 * give. capnp
 * allocates the whole frame its table declares; this keeps memory bounded.
 */
const CLI_MAX_ZERO_FILL_BYTES = 128 * 1024 * 1024;

/** `capnp` reads each packed message with `PackedMessageReader` until the input ends. */
function* iteratePackedMessages(input: Uint8Array): Generator<Message> {
  let offset = 0;
  while (offset < input.byteLength) {
    const { frame, end } = readPackedFrame(input, {
      offset,
      traversalWords: CLI_MAX_PACKED_WORDS,
    });
    yield Message.viewFlat(frame, CLI_READ_LIMITS);
    offset = end;
  }
}

/** `capnp` checks this many leading bytes before reading any input. */
const SNIFF_BYTES = 8192;

/**
 * The `capnp` CLI's `isPlausiblyText`. Before the first `(` only whitespace
 * and `#` comments may appear. Up to the first quote after it, no byte may
 * be DEL or a control character other than TAB, LF, VT or CR.
 */
function isPlausiblyText(prefix: Uint8Array): boolean {
  let state: "preamble" | "comment" | "body" = "preamble";
  for (const c of prefix) {
    if (state === "preamble") {
      if (c === 0x28) {
        state = "body";
        continue;
      }
      if (c === 0x23) {
        state = "comment";
        continue;
      }
      if (c !== 0x20 && (c < 0x09 || c > 0x0d)) return false;
    } else if (state === "comment") {
      if (c === 0x0a) {
        state = "preamble";
        continue;
      }
    } else if (c === 0x22 || c === 0x27) {
      return true;
    }
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0b && c !== 0x0d) || c === 0x7f) {
      return false;
    }
  }
  return true;
}

/**
 * The `capnp` CLI's `isPlausiblyJson`. Before the first `{` only whitespace
 * other than FF and comments running from `#` or `/` to the end of the line
 * may appear. Up to the first `"` after it, no byte may be DEL or a control
 * character other than NUL, TAB, LF, VT or CR.
 */
function isPlausiblyJson(prefix: Uint8Array): boolean {
  let state: "preamble" | "comment" | "body" = "preamble";
  for (const c of prefix) {
    if (state === "preamble") {
      if (c === 0x7b) {
        state = "body";
        continue;
      }
      if (c === 0x23 || c === 0x2f) {
        state = "comment";
        continue;
      }
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0b && c !== 0x0d) return false;
    } else if (state === "comment") {
      if (c === 0x0a) {
        state = "preamble";
        continue;
      }
    } else if (c === 0x22) {
      return true;
    }
    if ((c > 0 && c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0b && c !== 0x0d) || c === 0x7f) {
      return false;
    }
  }
  return true;
}

/** The `capnp` CLI's verdict on whether input is in the format named. */
type Plausibility = "impossible" | "implausible" | "wrongType" | "plausible";

function plausibleOrWrongType(p: Plausibility): boolean {
  return p === "plausible" || p === "wrongType";
}

function loadU32At(prefix: Uint8Array, at: number): number {
  return (prefix[at]! | (prefix[at + 1]! << 8) | (prefix[at + 2]! << 16) | (prefix[at + 3]! << 24)) >>> 0;
}

/**
 * The `capnp` CLI's `isPlausiblyFlat`. Its empty-struct exception names
 * `ff ff ff ff 00 00 00 00`, which the tag check before it already refuses,
 * so a zero-sized root struct (offset -1) counts as a negative offset.
 */
function isPlausiblyFlat(
  prefix: Uint8Array,
  rootSchema: StructSchema | undefined,
  segmentCount = 1,
): Plausibility {
  if (prefix.byteLength < 8) return "plausible";
  if ((prefix[0]! & 3) === 2) {
    const segmentId = loadU32At(prefix, 4);
    return segmentId === 0 || segmentId >= segmentCount ? "impossible" : "plausible";
  }
  if ((prefix[0]! & 3) !== 0) return "impossible";
  if ((prefix[3]! & 0x80) !== 0) return "impossible";
  if ((prefix[3]! & 0xe0) !== 0) return "implausible";
  const data = prefix[4]! | (prefix[5]! << 8);
  const pointers = prefix[6]! | (prefix[7]! << 8);
  if (data + pointers > 2048) return "implausible";
  const dw = rootSchema?.dataWordCount ?? 0;
  const pw = rootSchema?.pointerCount ?? 0;
  if ((data < dw && pointers > pw) || (data > dw && pointers < pw)) return "wrongType";
  if (data > dw && data - dw > 128) return "wrongType";
  if (pointers > pw && pointers - pw > 128) return "wrongType";
  return "plausible";
}

/** The `capnp` CLI's `isPlausiblyBinary`; the segment count wraps like a `uint32_t`. */
function isPlausiblyBinary(prefix: Uint8Array, rootSchema: StructSchema | undefined): Plausibility {
  if (prefix.byteLength < 8) return "plausible";
  const segmentCount = (loadU32At(prefix, 0) + 1) >>> 0;
  if (segmentCount > 65536) return "impossible";
  if (segmentCount > 256) return "implausible";
  if (loadU32At(prefix, 4) > 1 << 27) return "implausible";
  let segment0Offset = 4 + segmentCount * 4;
  if (segment0Offset % 8 !== 0) segment0Offset += 4;
  if (prefix.byteLength < segment0Offset + 8) return "plausible";
  return isPlausiblyFlat(prefix.subarray(segment0Offset), rootSchema, segmentCount);
}

/** The `capnp` CLI's `isPlausiblyPacked`: unpack at most 1 KiB, then check that. */
function isPlausiblyPacked(
  prefix: Uint8Array,
  checkUnpacked: (unpacked: Uint8Array) => Plausibility,
): Plausibility {
  const unpacked: number[] = [];
  let pos = 0;
  const end = Math.min(prefix.byteLength, 1024);
  while (pos < end) {
    const tag = prefix[pos++]!;
    for (let i = 0; i < 8 && pos < end; i++) {
      if (tag & (1 << i)) {
        const b = prefix[pos++]!;
        if (b === 0) return "impossible";
        unpacked.push(b);
      } else {
        unpacked.push(0);
      }
    }
    if (pos === end) break;
    if (tag === 0) {
      const count = prefix[pos++]! * 8;
      for (let i = 0; i < count; i++) unpacked.push(0);
    } else if (tag === 0xff) {
      const count = prefix[pos++]! * 8;
      const n = Math.min(count, end - pos);
      for (let i = 0; i < n; i++) unpacked.push(prefix[pos + i]!);
      pos += n;
    }
  }
  return checkUnpacked(Uint8Array.from(unpacked));
}

function isPlausibly(
  format: WireFormat,
  prefix: Uint8Array,
  rootSchema: StructSchema | undefined,
): Plausibility {
  switch (format) {
    case "binary":
      return isPlausiblyBinary(prefix, rootSchema);
    case "packed":
      return isPlausiblyPacked(prefix, (u) => isPlausiblyBinary(u, rootSchema));
    case "flat":
    case "canonical":
      return isPlausiblyFlat(prefix, rootSchema);
    case "flat-packed":
      return isPlausiblyPacked(prefix, (u) => isPlausiblyFlat(u, rootSchema));
    case "text":
      return isPlausiblyText(prefix) ? "plausible" : "impossible";
    case "json":
      return isPlausiblyJson(prefix) ? "plausible" : "impossible";
  }
}

const GUESS_ORDER: readonly WireFormat[] = ["binary", "text", "packed", "json", "flat", "flat-packed"];

function guessFormat(prefix: Uint8Array, rootSchema: StructSchema | undefined): WireFormat | null {
  return GUESS_ORDER.find((f) => plausibleOrWrongType(isPlausibly(f, prefix, rootSchema))) ?? null;
}

/** Input `checkPlausibility` rejects. `capnp` reports it as a usage error of the command. */
export class ImplausibleInputError extends CapnpError {
  constructor(message: string) {
    super("ARG", message);
  }
}

/**
 * The `capnp` CLI's `checkPlausibility` on the first buffered read: throw
 * when the input cannot be in `format`, and warn when it looks unlikely.
 */
function checkPlausibility(
  format: WireFormat,
  prefix: Uint8Array,
  rootSchema: StructSchema | undefined,
  warn: (message: string) => void,
): void {
  const verdict = isPlausibly(format, prefix, rootSchema);
  if (verdict === "plausible") return;
  const guess = guessFormat(prefix, rootSchema);
  if (verdict === "impossible") {
    throw new ImplausibleInputError(
      guess === null
        ? `The input is not in "${format}" format.`
        : `The input is not in "${format}" format. It looks like it is in "${guess}" format. Try that instead.`,
    );
  }
  if (verdict === "implausible") {
    warn(
      guess === null
        ? "*** WARNING ***\n" +
            `The input data does not appear to be in "${format}" format, nor\n` +
            `in any other known format. I'll try to parse it in "${format}"\n` +
            "format anyway, as you requested. Use --quiet to suppress this warning.\n" +
            "*** END WARNING ***"
        : "*** WARNING ***\n" +
            `The input data does not appear to be in "${format}" format. It\n` +
            `looks like it may be in "${guess}" format. I'll try to parse\n` +
            `it in "${format}" format as you requested, but if it doesn't work,\n` +
            `try "${format}" instead. Use --quiet to suppress this warning.\n` +
            "*** END WARNING ***",
    );
    return;
  }
  if (format === "flat" && plausibleOrWrongType(isPlausiblyBinary(prefix, rootSchema))) {
    warn(
      "*** WARNING ***\n" +
        "The input data does not appear to match the schema that you specified. I'll try\n" +
        "to parse it anyway, but if it doesn't look right, please verify that you\n" +
        'have the right schema. This could also be because the input is not in "flat"\n' +
        "format; indeed, it looks like this input may be in regular binary format,\n" +
        'so you might want to try "binary" instead.  Use --quiet to suppress this\n' +
        "warning.\n" +
        "*** END WARNING ***",
    );
  } else if (
    format === "flat-packed" &&
    plausibleOrWrongType(isPlausibly("packed", prefix, rootSchema))
  ) {
    warn(
      "*** WARNING ***\n" +
        "The input data does not appear to match the schema that you specified. I'll try\n" +
        "to parse it anyway, but if it doesn't look right, please verify that you\n" +
        'have the right schema. This could also be because the input is not in "flat-packed"\n' +
        "format; indeed, it looks like this input may be in regular packed format,\n" +
        'so you might want to try "packed" instead.  Use --quiet to suppress this\n' +
        "warning.\n" +
        "*** END WARNING ***",
    );
  } else {
    warn(
      "*** WARNING ***\n" +
        "The input data does not appear to be the type that you specified.  I'll try\n" +
        "to parse it anyway, but if it doesn't look right, please verify that you\n" +
        "have the right type.  Use --quiet to suppress this warning.\n" +
        "*** END WARNING ***",
    );
  }
}

export interface ReadFormatOptions {
  /**
   * Skip the check that the input looks like the format named, like
   * `capnp convert --quiet`.
   */
  quiet?: boolean;
  /** Receives the warnings `capnp` prints for input that looks unlikely. */
  warn?: (message: string) => void;
}

/** Read zero or more messages from `input` in `from` format. */
export function readMessagesInFormat(
  input: Uint8Array,
  from: WireFormat,
  rootSchema?: StructSchema,
  opts?: ReadFormatOptions,
): Message[] {
  return Array.from(
    iterateMessagesInFormat(new InputQueue(new ArraySource(input)), from, rootSchema, opts),
    (m) => m.message,
  );
}

/**
 * A message read from a stream. `error` is the first error capnp recovers
 * from while translating text input; capnp writes the message and then
 * reports it.
 */
interface StreamMessage {
  readonly message: Message;
  readonly error?: TextInputError;
  /**
   * Called after the message is written. Returns an error capnp reports
   * only when converting the message reported none.
   */
  readonly finish?: () => TextInputError | undefined;
}

/**
 * Read messages one at a time, as `capnp` converts each before it reads the
 * next. Binary, packed, text and JSON input is read in pieces; flat,
 * flat-packed and canonical input is read whole, as capnp reads it.
 * Errors capnp recovers from are thrown unless `recover` is set.
 */
function* iterateMessagesInFormat(
  source: InputQueue,
  from: WireFormat,
  rootSchema?: StructSchema,
  opts?: ReadFormatOptions & { recover?: boolean },
): Generator<StreamMessage> {
  if (!source.hasAtLeast(1)) return;
  if (opts?.quiet !== true) {
    checkPlausibility(from, source.peek(SNIFF_BYTES), rootSchema, opts?.warn ?? (() => {}));
  }
  const wrap = function* (messages: Iterable<Message>): Generator<StreamMessage> {
    for (const message of messages) yield { message };
  };

  switch (from) {
    case "binary":
      if (opts?.recover) return yield* readRecoveringStream(source, false, CLI_MAX_ZERO_FILL_BYTES);
      return yield* wrap(iterateFramedMessages(source.readAll()));
    case "packed":
      if (opts?.recover) return yield* readRecoveringStream(source, true, CLI_MAX_ZERO_FILL_BYTES);
      return yield* wrap(iteratePackedMessages(source.readAll()));
    case "flat": {
      const input = source.readAll();
      const wordBytes = (input.byteLength >>> 3) * WORD_BYTES;
      if (wordBytes === 0 && opts?.recover) {
        // capnp reads input shorter than one word as a message with no root;
        // a zero word reads as the empty struct.
        yield {
          message: Message.fromSegments([new Uint8Array(WORD_BYTES)], CLI_READ_LIMITS),
          error: { description: NO_ROOT_POINTER, location: "capnp/message.c++:99" },
        };
        return;
      }
      assertCapnp(wordBytes > 0, "FRAMING", "flat input shorter than one word");
      yield {
        message: Message.fromSegments([input.subarray(0, wordBytes)], CLI_READ_LIMITS),
      };
      return;
    }
    case "flat-packed": {
      const raw = readFlatPackedWords(source.readAll(), CLI_MAX_PACKED_WORDS);
      yield { message: messageFromRawSegment(raw, CLI_READ_LIMITS) };
      return;
    }
    case "canonical": {
      const input = source.readAll();
      const wordBytes = (input.byteLength >>> 3) * WORD_BYTES;
      assertCapnp(
        wordBytes > 0 && wordBytes === input.byteLength,
        "CANONICAL",
        "canonical input must be non-empty and word-aligned",
      );
      const msg = Message.fromSegments([input.subarray(0, wordBytes)], CLI_READ_LIMITS);
      assertCapnp(
        isCanonical(msg),
        "CANONICAL",
        "input message is not in canonical form",
      );
      yield { message: msg };
      return;
    }
    case "text": {
      assertCapnp(
        rootSchema !== undefined,
        "ARG",
        "text format requires <schema> and <type>",
      );
      for (const slice of readTextMessages(source)) {
        const builder = new MessageBuilder();
        const root = initDynamicRoot(builder, rootSchema);
        let error: TextInputError | undefined;
        new TextCodec().decodeStructBytes(
          slice,
          root,
          opts?.recover ? (e) => { error ??= e; } : undefined,
        );
        yield { message: Message.fromFlat(builder.toFlat(), CLI_READ_LIMITS), error };
      }
      return;
    }
    case "json": {
      assertCapnp(
        rootSchema !== undefined,
        "ARG",
        "json format requires <schema> and <type>",
      );
      for (const slice of readJsonMessages(source)) {
        // `decodeJson` builds with a fresh reader, so library defaults (8Mi
        // words, depth 64) would apply. `capnp` reads the built message with
        // the lifted limits from capnp.c++ (builder arena is unlimited).
        // `ParseErrorCatcher` is in scope for the decode, so a recoverable
        // failure keeps the fallback value and is reported with the message.
        let error: TextInputError | undefined;
        const decoded = decodeJson(
          Uint8Array.from(slice, (ch) => ch.charCodeAt(0)),
          rootSchema,
          opts?.recover ? { onRecoverable: (e) => { error ??= e; } } : undefined,
        );
        yield { message: Message.fromSegments(decoded.segments, CLI_READ_LIMITS), error };
      }
      return;
    }
  }
}

export interface WriteFormatOptions {
  short?: boolean;
  segmentSize?: number;
  /**
   * `$Json` annotation handling for JSON output. `capnp convert` applies
   * them. `capnp eval` keeps the annotated struct layout but applies none,
   * so eval passes `"layoutOnly"`.
   */
  annotations?: JsonAnnotationMode;
}

/**
 * The root as `capnp convert` reads it, an `AnyStruct`. With an
 * `onRecoverable` handler on `msg`, a root capnp-C++ cannot read as a struct
 * is reported and read as the empty struct, and a null root is the empty
 * struct as well.
 */
function convertRoot(msg: Message): Ptr {
  if (msg.onRecoverable === undefined) return msg.root();
  if (msg.segmentCount === 0 || msg.segWords(0) < 1) {
    msg.recover(NO_ROOT_POINTER, "capnp/message.c++:99");
    return emptyRoot(msg);
  }
  const root = msg.root("struct");
  return root.kind === PtrKind.Struct ? root : emptyRoot(msg);
}

function emptyRoot(msg: Message): Ptr {
  return Ptr.struct(msg, 0, 0, 0, 0);
}

function rebuildMessageRoot(root: Ptr, segmentSize = 0): MessageBuilder {
  const b =
    segmentSize > 0
      ? new MessageBuilder({
          firstWords: segmentSize,
          fixedSegmentGrowth: true,
        })
      : new MessageBuilder();
  const slot = b.rootSlot();
  deepCopyPtrToSlot(b, slot, root, 0);
  return b;
}

function buildFlatSingleSegment(root: Ptr): Uint8Array {
  const b = new MessageBuilder({ forceSingle: true });
  const slot = b.rootSlot();
  deepCopyPtrToSlot(b, slot, root, 0);
  return b.segmentData(0).slice();
}

/**
 * Write one `Message` in `to` format. Errors capnp recovers from while
 * reading are passed to `msg.onRecoverable` when it is set, and the C++
 * fallback is written.
 */
export function writeMessageInFormat(
  msg: Message,
  to: WireFormat,
  rootSchema?: StructSchema,
  opts?: WriteFormatOptions,
): Uint8Array {
  const pretty = !(opts?.short ?? false);
  const segSize = opts?.segmentSize ?? 0;
  // A message with no limits has no budget to reset. Reading it in place
  // keeps the order in which a stream reader reads segments on first use.
  const fresh =
    msg.traversalLeft === Infinity && msg.depthLimit === Infinity
      ? msg
      : Message.fromSegments(msg.segments, {
          ...CLI_READ_LIMITS,
          segmentLimit: Math.max(msg.segments.length, 1),
        });
  fresh.onRecoverable = msg.onRecoverable;

  const onRecoverable = msg.onRecoverable;
  switch (to) {
    case "binary":
    case "packed": {
      // The root is read before the copy, so its errors keep their text.
      const root = convertRoot(fresh);
      if (onRecoverable !== undefined) {
        fresh.onRecoverable = (e) => onRecoverable(copyPointerError(e));
      }
      try {
        const flat = rebuildMessageRoot(root, segSize).toFlat();
        return to === "binary" ? flat : pack(flat);
      } finally {
        fresh.onRecoverable = onRecoverable;
      }
    }
    case "flat":
      return buildFlatSingleSegment(convertRoot(fresh));
    case "flat-packed":
      return pack(buildFlatSingleSegment(convertRoot(fresh)));
    case "canonical":
      return canonicalizeRoot(fresh);
    case "text": {
      assertCapnp(
        rootSchema !== undefined,
        "ARG",
        "text format requires <schema> and <type>",
      );
      const reader = rootReader(fresh, rootSchema);
      const text = encodeTextBytes(reader, { pretty, readCapabilities: false });
      const out = new Uint8Array(text.byteLength + 1);
      out.set(text);
      out[text.byteLength] = 0x0a;
      return out;
    }
    case "json": {
      assertCapnp(
        rootSchema !== undefined,
        "ARG",
        "json format requires <schema> and <type>",
      );
      const reader = rootReader(fresh, rootSchema);
      const json = encodeJsonBytes(reader, {
        pretty,
        annotations: opts?.annotations ?? true,
      });
      const out = new Uint8Array(json.byteLength + 1);
      out.set(json);
      out[json.byteLength] = 0x0a;
      return out;
    }
  }
}

const EMPTY_CANONICAL = Uint8Array.of(0xfc, 0xff, 0xff, 0xff, 0, 0, 0, 0);

/**
 * `AnyStruct::Reader::canonicalize` of the root. A pointer the copy cannot
 * read is left null; when that leaves the result out of canonical form,
 * capnp-C++ fails its final check, and so does `canonicalize`.
 */
function canonicalizeRoot(msg: Message): Uint8Array {
  if (msg.onRecoverable === undefined) return canonicalize(msg, CLI_READ_LIMITS);
  const root = convertRoot(msg);
  if (root.dwords === 0 && root.pwords === 0) return EMPTY_CANONICAL.slice();
  return canonicalize(msg, CLI_READ_LIMITS);
}

function rootReader(msg: Message, rootSchema: StructSchema): DynamicStructReader {
  if (msg.onRecoverable === undefined) return DynamicStruct.fromMessage(msg, rootSchema);
  return new DynamicStructReader(rootSchema, convertRoot(msg));
}

/**
 * Convert a stream as `capnp convert` does, writing each message before the
 * next is read. An error capnp recovers from is reported after the message
 * it belongs to and makes the result 1. Other errors are thrown, after the
 * messages before them were written.
 */
function writeConvertedStream(
  input: InputQueue,
  from: WireFormat,
  to: WireFormat,
  rootSchema: StructSchema | undefined,
  opts: WriteFormatOptions & ReadFormatOptions,
  writeOut: (chunk: Uint8Array) => void,
  writeErr: (message: string) => void,
): number {
  let status = 0;
  for (const { message, error: inputError, finish } of iterateMessagesInFormat(input, from, rootSchema, {
    quiet: opts.quiet,
    warn: writeErr,
    recover: true,
  })) {
    let readError: RecoverableReadError | undefined;
    message.onRecoverable = (e) => {
      readError ??= e;
    };
    writeOut(writeMessageInFormat(message, to, rootSchema, opts));
    message.onRecoverable = undefined;
    const trailing = finish?.();
    const error = inputError ?? readError ?? trailing;
    if (error !== undefined) {
      writeErr(
        "*** ERROR CONVERTING PREVIOUS MESSAGE ***\n" +
          "The following error occurred while converting the message above.\n" +
          "This probably means the input data is invalid/corrupted.\n" +
          `Exception description: ${error.description}\n` +
          `Code location: ${error.location}\n` +
          "*** END ERROR ***",
      );
      status = 1;
    }
  }
  return status;
}

/** Convert a stream buffer from `from` format to `to` format. */
export function convertStream(
  input: Uint8Array,
  from: WireFormat,
  to: WireFormat,
  rootSchema?: StructSchema,
  opts?: WriteFormatOptions & ReadFormatOptions,
): Uint8Array {
  const messages = readMessagesInFormat(input, from, rootSchema, { quiet: opts?.quiet });
  // capnp writes one flat or canonical message after another. A multi-message
  // stream is the concatenation of those single-segment bodies.
  const chunks = messages.map((m) =>
    writeMessageInFormat(m, to, rootSchema, opts),
  );
  return concatBytes(chunks);
}

// ---------------------------------------------------------------------------
// Schema file compilation / CGR loading
// ---------------------------------------------------------------------------

export interface SchemaLoadOptions {
  importPaths?: readonly string[];
  noStandardImport?: boolean;
  cgr?: boolean;
}

function findCapnpStandardInclude(): string | null {
  const whichProc = spawnSync("which", ["capnp"], { encoding: "utf-8" });
  if (whichProc.status !== 0 || !whichProc.stdout) return null;
  const binPath = whichProc.stdout.trim();
  if (!binPath) return null;
  const candidate = resolve(dirname(binPath), "..", "include");
  return existsSync(joinPath(candidate, "capnp", "schema.capnp"))
    ? candidate
    : null;
}

function joinPath(...parts: string[]): string {
  return resolve(...parts);
}

type CompileResult =
  | { ok: true; stdout: Buffer }
  | { ok: false; stderr: string };

function runCapnpCompile(args: readonly string[]): CompileResult {
  const proc = spawnSync("capnp", args, {
    maxBuffer: 64 * 1024 * 1024,
  });
  if (proc.error) {
    throw new CapnpError(
      "UNSUPPORTED",
      `failed to execute 'capnp compile': ${proc.error.message}`,
    );
  }
  if (proc.status !== 0) {
    const errText = proc.stderr ? proc.stderr.toString("utf-8").trim() : "";
    return {
      ok: false,
      stderr: errText || `capnp compile exited with status ${proc.status}`,
    };
  }
  return { ok: true, stdout: proc.stdout };
}

const DUPLICATE_ID_LINE = /^(.+?):\d+:\d+: error: Duplicate ID (@0x[0-9a-f]+)\.$/;
const ORIGINAL_ID_LINE =
  /^(.+?):\d+:\d+: error: ID (@0x[0-9a-f]+) originally used here\.$/;

/**
 * capnp convert, decode, encode and eval compile lazily and drop annotations,
 * so a schema tree that ships its own copy of a standard file (such as
 * capnp/c++.capnp) loads there even though `capnp compile` reports the two
 * copies as a duplicate ID.
 * Returns the tree roots that make both imports name the same file, or an
 * empty list when some duplicate is not of that form.
 */
function duplicateIdRoots(
  stderr: string,
  includes: readonly string[],
): string[] {
  const duplicates = new Map<string, string>();
  const originals = new Map<string, string>();
  for (const line of stderr.split("\n")) {
    const dup = DUPLICATE_ID_LINE.exec(line);
    if (dup) duplicates.set(dup[2]!, resolve(dup[1]!));
    const orig = ORIGINAL_ID_LINE.exec(line);
    if (orig) originals.set(orig[2]!, resolve(orig[1]!));
  }
  const roots: string[] = [];
  for (const [id, dupPath] of duplicates) {
    const origPath = originals.get(id);
    if (origPath === undefined) return [];
    const root =
      sharedTreeRoot(dupPath, origPath, includes) ??
      sharedTreeRoot(origPath, dupPath, includes);
    if (root === null) return [];
    if (!roots.includes(root)) roots.push(root);
  }
  return roots;
}

function sharedTreeRoot(
  includedPath: string,
  otherPath: string,
  includes: readonly string[],
): string | null {
  if (includedPath === otherPath) return null;
  for (const dir of includes) {
    const prefix = resolve(dir) + sep;
    if (!includedPath.startsWith(prefix)) continue;
    const tail = includedPath.slice(prefix.length);
    if (otherPath.endsWith(sep + tail)) {
      const root = otherPath.slice(0, otherPath.length - tail.length - 1);
      return root === "" ? sep : root;
    }
  }
  return null;
}

const MISSING_FILE_ID_LINE =
  /^(.+?):1:1: error: File does not declare an ID\.  I've generated one for you\.  Add this line to your file: (@0x[0-9a-f]+);$/;
const IMPORT_OR_STRING =
  /#[^\n]*|"(?:[^"\\\n]|\\.)*"|\b((?:import|embed)\s*)"((?:[^"\\\n]|\\.)*)"/g;

function rewriteImportPaths(
  source: string,
  dir: string,
  mapPath: (absolutePath: string) => string,
): string | null {
  let failed = false;
  const out = source.replace(
    IMPORT_OR_STRING,
    (match, keyword: string | undefined, path: string | undefined) => {
      if (keyword === undefined || path === undefined) return match;
      if (path.startsWith("/")) return match;
      if (path.includes("\\")) {
        failed = true;
        return match;
      }
      const target = mapPath(resolve(dir, path));
      if (target.includes('"') || target.includes("\\")) failed = true;
      return `${keyword}"${target}"`;
    },
  );
  return failed ? null : out;
}

const ERROR_LINE = /^(.+?):(\d+):(\d+)(?:-\d+)?: error: /;
const DECLARATION_NAME = /^(?:struct|enum|interface|const|annotation|using)\s+([A-Za-z_]\w*)/;

interface Declaration {
  readonly start: number;
  readonly end: number;
  readonly name: string | null;
}

/** The top-level statements of a schema source, with the name each declares. */
function topLevelDeclarations(source: string): Declaration[] {
  const out: Declaration[] = [];
  let depth = 0;
  let start = -1;
  const close = (end: number): void => {
    const name = DECLARATION_NAME.exec(source.slice(start, end))?.[1] ?? null;
    out.push({ start, end, name });
    start = -1;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "#") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (start < 0 && /\s/.test(c)) continue;
    if (start < 0) start = i;
    if (c === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === "\\") i++;
      }
    } else if (c === "(" || c === "[" || c === "{") {
      depth++;
    } else if (c === ")" || c === "]") {
      depth--;
    } else if (c === "}") {
      if (--depth === 0) close(i + 1);
    } else if (c === ";" && depth === 0) {
      close(i + 1);
    }
  }
  return out;
}

/**
 * capnp eval compiles only the declarations the evaluated name needs, so an
 * error in another declaration of the file is not reported. `capnp compile`
 * compiles all of them. This blanks the top-level declarations of `source`
 * that hold an error, keeping line and column numbers, unless one of them is
 * `keep` or declares no name.
 */
function blankFailedDeclarations(
  source: string,
  errors: readonly (readonly [number, number])[],
  keep: string,
): string | null {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") lineStarts.push(i + 1);
  }
  const declarations = topLevelDeclarations(source);
  const blank = new Set<Declaration>();
  for (const [line, column] of errors) {
    const offset = (lineStarts[line - 1] ?? Infinity) + column - 1;
    const declaration = declarations.find((d) => d.start <= offset && offset < d.end);
    if (declaration === undefined || declaration.name === null || declaration.name === keep) {
      return null;
    }
    blank.add(declaration);
  }
  let out = source;
  for (const d of blank) {
    out = out.slice(0, d.start) + out.slice(d.start, d.end).replace(/[^\n]/g, " ") + out.slice(d.end);
  }
  return out;
}

/**
 * Errors `capnp` reports for a file however little of it a command compiles:
 * IDs the parser rejects, and the name and ID checks of the file scope.
 */
const EAGER_ERROR = /: error: Invalid ID\.  /;
const FILE_SCOPE_ERROR =
  /: error: (?:Type names must begin with a capital letter\.|Non-type names must begin with a lower-case letter\.|'[^']*' is already defined in this scope\.|'[^']*' previously defined here\.|Duplicate ID @0x[0-9a-f]+\.|ID @0x[0-9a-f]+ originally used here\.)$/;

function eagerErrorLines(stderr: string, schemaPath: string): Set<string> {
  const top = resolve(schemaPath);
  let source: string | undefined;
  const out = new Set<string>();
  for (const line of stderr.split("\n")) {
    const e = ERROR_LINE.exec(line);
    if (e === null) continue;
    if (EAGER_ERROR.test(line)) {
      out.add(line);
    } else if (FILE_SCOPE_ERROR.test(line) && resolve(e[1]!) === top) {
      source ??= readFileSync(top, "latin1");
      if (braceDepthAt(source, Number(e[2]), Number(e[3])) === 0) out.add(line);
    }
  }
  return out;
}

function braceDepthAt(source: string, line: number, column: number): number {
  let row = 1;
  let col = 1;
  let depth = 0;
  for (let i = 0; i < source.length && (row < line || (row === line && col < column)); i++) {
    const c = source[i]!;
    if (c === "\n") {
      row++;
      col = 1;
      continue;
    }
    col++;
    if (c === "#") {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
    } else if (c === '"') {
      for (i++; i < source.length && source[i] !== '"' && source[i] !== "\n"; i++, col++) {
        if (source[i] === "\\") {
          i++;
          col++;
        }
      }
      col++;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
    }
  }
  return depth;
}

/** A line `capnp compile` prints that does not make it fail. */
const WARNING_LINE = /: warning: /;

/**
 * The number of `.capnp` files `schemaPath` imports, directly or through
 * other files, and itself, each counted once by its real path. An import
 * from the import path counts every directory that may hold it.
 */
function importClosureSize(schemaPath: string, includes: readonly string[]): number {
  const seen = new Set<string>();
  const pending = [resolve(schemaPath)];
  while (pending.length > 0) {
    const file = pending.pop()!;
    let source: string;
    try {
      const real = realpathSync(file);
      if (seen.has(real)) continue;
      seen.add(real);
      source = readFileSync(real, "latin1");
    } catch {
      continue;
    }
    for (const [, keyword, path] of source.matchAll(IMPORT_OR_STRING)) {
      if (keyword === undefined || path === undefined || !keyword.startsWith("import")) continue;
      if (path.startsWith("/")) {
        for (const dir of includes) pending.push(joinPath(dir, path.slice(1)));
      } else {
        pending.push(resolve(dirname(file), path));
      }
    }
  }
  return seen.size;
}

/**
 * Compile for `capnp eval`, which neither requires file IDs nor reports errors
 * in declarations the evaluated name does not use. `capnp compile` has
 * neither option, so this compiles copies: a file without an ID gets the ID
 * capnp suggests on line 1, so that line numbers match, and the declarations
 * of the evaluated file that hold errors are blanked. Relative imports in the
 * copies become absolute paths found through `-I/`.
 * `capnp compile` reports a missing ID in an imported file only once the file
 * importing it has one, so each round copies the files it newly reports.
 * New errors in the evaluated file mean a blanked declaration was needed;
 * they are blanked too until the evaluated declaration holds one. Any other
 * failure is shown with the paths and columns of the original files.
 * After a parse error `capnp` stops, so there is no retry.
 */
function compileForEval(
  stderr: string,
  schemaPath: string,
  target: string,
  includes: readonly string[],
  compile: (file: string, lastIncludes: readonly string[]) => CompileResult,
): CompileResult | null {
  if (/: error: Parse error[.:]/.test(stderr)) return null;
  const top = resolve(schemaPath);
  const ids = new Map<string, string>();
  const shownPaths = new Map<string, string>([[top, schemaPath]]);
  const topErrors: [number, number][] = [];
  for (const line of stderr.split("\n")) {
    const m = MISSING_FILE_ID_LINE.exec(line);
    if (m) {
      ids.set(resolve(m[1]!), m[2]!);
      shownPaths.set(resolve(m[1]!), m[1]!);
      continue;
    }
    // Errors in other files stay after blanking unless only a blanked
    // declaration used them, so the rounds below show them.
    const e = ERROR_LINE.exec(line);
    if (e && resolve(e[1]!) === top) {
      shownPaths.set(top, e[1]!);
      topErrors.push([Number(e[2]), Number(e[3])]);
    }
  }
  const keep = target.split(/[.([]/)[0]!;
  const topSource = readFileSync(top, "latin1");
  const topId = ids.get(top);
  const prefix = topId === undefined ? "" : `${topId}; `;

  const tmp = mkdtempSync(joinPath(tmpdir(), "capnp-ts-eval-"));
  try {
    const files = new Set([top, ...ids.keys()]);
    const copies = new Map<string, string>();
    let index = 0;
    for (const original of files) {
      copies.set(original, joinPath(tmp, `${index++}-${basename(original)}`));
    }
    const write = (original: string, source: string): boolean => {
      const rewritten = rewriteImportPaths(
        source,
        dirname(original),
        (path) => copies.get(path) ?? path,
      );
      if (rewritten === null) return false;
      const id = ids.get(original);
      writeFileSync(copies.get(original)!, id === undefined ? rewritten : `${id}; ${rewritten}`, "latin1");
      return true;
    };
    const copyTop = copies.get(top)!;
    const shownFailure = (result: CompileResult & { ok: false }): CompileResult => {
      let text = result.stderr;
      for (const [original, copy] of copies) {
        // The ID written in front of line 1 moves its columns.
        const id = ids.get(original);
        if (id !== undefined) {
          const shift = id.length + 2;
          const paths = [copy, relative(process.cwd(), copy)];
          const unshift = (line: string): string => {
            const m = /^(.+?):1:(\d+)(?:-(\d+))?:/.exec(line);
            if (m === null || !paths.includes(m[1]!)) return line;
            const to = m[3] === undefined ? "" : `-${Number(m[3]) - shift}`;
            return `${m[1]}:1:${Number(m[2]) - shift}${to}:${line.slice(m[0].length)}`;
          };
          text = text.split("\n").map(unshift).join("\n");
        }
        const shown = shownPaths.get(original)!;
        text = text.split(copy).join(shown);
        text = text.split(relative(process.cwd(), copy)).join(shown);
      }
      return { ok: false, stderr: text };
    };

    // Each round but the last copies 1 more file or blanks 1 more top-level
    // declaration. `maxRounds` also stops the rounds when capnp names files
    // outside the import closure counted here.
    const maxRounds = importClosureSize(top, includes) + topLevelDeclarations(topSource).length + 2;
    let result: CompileResult = { ok: false, stderr };
    for (let round = 0; round < maxRounds; round++) {
      const blanked =
        topErrors.length > 0 ? blankFailedDeclarations(topSource, topErrors, keep) : null;
      if (blanked === null && ids.size === 0) return null;
      for (const original of ids.keys()) {
        if (original !== top && !write(original, readFileSync(original, "latin1"))) return null;
      }
      if (!write(top, blanked ?? topSource)) return null;
      result = compile(copyTop, ["/"]);
      if (result.ok) return result;
      const rows: [number, number][] = [];
      let newIds = false;
      let other = false;
      for (const line of result.stderr.split("\n")) {
        if (line.trim() === "" || WARNING_LINE.test(line)) continue;
        const m = MISSING_FILE_ID_LINE.exec(line);
        const missing = m === null ? null : resolve(m[1]!);
        if (missing !== null && !copies.has(missing) && existsSync(missing)) {
          ids.set(missing, m![2]!);
          shownPaths.set(missing, m![1]!);
          copies.set(missing, joinPath(tmp, `${index++}-${basename(missing)}`));
          newIds = true;
          continue;
        }
        const e = ERROR_LINE.exec(line);
        if (e && resolve(e[1]!) === copyTop) {
          const row = Number(e[2]);
          rows.push([row, Number(e[3]) - (row === 1 ? prefix.length : 0)]);
        } else {
          other = true;
        }
      }
      if (newIds) continue;
      // Blanking more of the evaluated file is only for its own errors.
      if (blanked === null || other || rows.length === 0) return shownFailure(result);
      topErrors.push(...rows);
    }
    return result.ok ? result : shownFailure(result);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function loadSchemaFromFile(
  schemaPath: string,
  opts?: SchemaLoadOptions,
): { loader: SchemaLoader; fileId: bigint | undefined } {
  return loadSchema(schemaPath, opts);
}

/**
 * How `capnp` compiles for one command: only what `name` needs, as
 * `compileForEval` does. Errors `capnp` reports whatever it compiles go to
 * `onErrors`, and the command still runs and exits with status 1.
 * `capnp encode`, `decode` and `convert` also report each file without an ID
 * that way, when `reportMissingIds` is set.
 */
interface LazyCompile {
  readonly name: string;
  readonly reportMissingIds: boolean;
  readonly onErrors: (lines: string) => void;
}

function loadSchema(
  schemaPath: string,
  opts: SchemaLoadOptions | undefined,
  lazy?: LazyCompile,
): { loader: SchemaLoader; fileId: bigint | undefined } {
  const useCgr =
    (opts?.cgr ?? false) ||
    schemaPath.endsWith(".cgr.bin") ||
    schemaPath.endsWith(".cgr");

  if (useCgr) {
    const bytes = new Uint8Array(readFileSync(schemaPath));
    const loader = SchemaLoader.fromCgr(bytes);
    return { loader, fileId: loader.requestedFiles()[0]?.id };
  }

  let includes: string[] = [...(opts?.importPaths ?? [])];
  if (!opts?.noStandardImport) {
    const envInc = findCapnpStandardInclude();
    if (envInc) includes.push(envInc);
  }
  const compile = (
    file: string,
    lastIncludes: readonly string[] = [],
  ): CompileResult => {
    const args: string[] = ["compile", "-o-"];
    if (opts?.noStandardImport) args.push("--no-standard-import");
    for (const dir of [...includes, ...lastIncludes]) args.push(`-I${dir}`);
    args.push(file);
    return runCapnpCompile(args);
  };

  let result = compile(schemaPath);
  if (!result.ok) {
    const roots = duplicateIdRoots(result.stderr, includes);
    if (roots.length > 0) {
      const plain = includes;
      includes = [...roots, ...includes];
      const retry = compile(schemaPath);
      // The roots stay when they settle every duplicate, also when the retry
      // fails for another reason, such as a missing file ID.
      if (retry.ok || !retry.stderr.split("\n").some((line) => DUPLICATE_ID_LINE.test(line))) {
        result = retry;
      } else {
        includes = plain;
      }
    }
  }
  if (!result.ok && lazy !== undefined) {
    const retry = compileForEval(result.stderr, schemaPath, lazy.name, includes, compile);
    if (retry !== null) {
      const eager = eagerErrorLines(result.stderr, schemaPath);
      const reported = result.stderr
        .split("\n")
        .filter((line) => eager.has(line) || (lazy.reportMissingIds && MISSING_FILE_ID_LINE.test(line)));
      if (reported.length > 0) lazy.onErrors(reported.join("\n"));
      result = retry;
    }
  }
  if (!result.ok) {
    throw new CapnpError("ARG", result.stderr);
  }

  const loader = SchemaLoader.fromCgr(new Uint8Array(result.stdout));
  return { loader, fileId: loader.requestedFiles()[0]?.id };
}

// ---------------------------------------------------------------------------
// `using` aliases in a root type name
// ---------------------------------------------------------------------------

/** `using` aliases of a schema file, by the dotted path of the scope that declares them. */
type SchemaAliases = Map<string, Map<string, string>>;

/** Most alias expansions in one type name; a cycle of aliases stops here. */
const MAX_ALIAS_EXPANSIONS = 64;

const TYPE_KEYWORDS = new Set([
  "Void",
  "Bool",
  "Int8",
  "Int16",
  "Int32",
  "Int64",
  "UInt8",
  "UInt16",
  "UInt32",
  "UInt64",
  "Float32",
  "Float64",
  "Text",
  "Data",
  "AnyPointer",
  "AnyStruct",
  "AnyList",
  "Capability",
]);

/**
 * The `using Name = Target;` and `using Target;` declarations of a schema
 * source, in the file scope and in named struct and interface scopes. A
 * target that imports a file is skipped.
 */
function parseSchemaAliases(source: string): SchemaAliases {
  const aliases: SchemaAliases = new Map();
  const scopes: (string | null)[] = [];
  let stmt: string[] = [];
  const word = /[A-Za-z_][A-Za-z0-9_]*/y;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "#") {
      const nl = source.indexOf("\n", i);
      i = nl < 0 ? source.length : nl + 1;
    } else if (c === '"') {
      i++;
      while (i < source.length && source[i] !== '"') i += source[i] === "\\" ? 2 : 1;
      i++;
      stmt.push('""');
    } else if (c === "{") {
      const named = stmt[0] === "struct" || stmt[0] === "interface" || stmt[0] === "enum";
      scopes.push(named && stmt[1] !== undefined ? stmt[1] : null);
      stmt = [];
      i++;
    } else if (c === "}") {
      scopes.pop();
      stmt = [];
      i++;
    } else if (c === ";") {
      if (stmt[0] === "using" && !scopes.includes(null)) {
        const eq = stmt.indexOf("=");
        const target = (eq < 0 ? stmt.slice(1) : stmt.slice(eq + 1)).join("");
        const name = eq < 0 ? /([A-Za-z_][A-Za-z0-9_]*)$/.exec(target)?.[1] : stmt[1];
        if (name !== undefined && target.length > 0 && !target.startsWith("import")) {
          const path = scopes.join(".");
          let scope = aliases.get(path);
          if (scope === undefined) aliases.set(path, (scope = new Map()));
          scope.set(name, target);
        }
      }
      stmt = [];
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      word.lastIndex = i;
      const m = word.exec(source);
      if (m !== null) {
        stmt.push(m[0]);
        i += m[0].length;
      } else {
        stmt.push(c);
        i++;
      }
    }
  }
  return aliases;
}

/** Split `expr` at `sep` outside parentheses. */
function splitOutsideParens(expr: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === sep && depth === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts.map((p) => p.trim());
}

/**
 * Rewrite `expr` so that it names its type from the file scope without
 * aliases, as the capnp compiler resolves a root type name. `scope` is the
 * dotted path of the scope `expr` is written in; a name is looked up there
 * first and then in each enclosing scope. `bindings` maps the generic
 * parameters of the scopes `expr` is written in to the types they are bound
 * to, as in `Gen(Text).Self` where `Self` is `Gen(T)`. `scopeArgs` is `scope`
 * with the arguments each generic scope is bound to, such as `Gen(Text)`,
 * so a name found in an enclosing scope keeps them.
 */
function expandTypeAliases(
  loader: SchemaLoader,
  fileId: bigint,
  aliases: SchemaAliases,
  expr: string,
  scope: string,
  budget: { left: number },
  bindings: ReadonlyMap<string, string> = new Map(),
  scopeArgs: string = scope,
): string {
  assertCapnp(budget.left-- > 0, "ARG", `too many aliases in '${expr}'`);
  const trimmed = expr.trim();
  if (TYPE_KEYWORDS.has(trimmed)) return trimmed;
  const bound = bindings.get(trimmed);
  if (bound !== undefined) return bound;
  if (trimmed.startsWith("List(") && trimmed.endsWith(")")) {
    return `List(${expandTypeAliases(loader, fileId, aliases, trimmed.slice(5, -1), scope, budget, bindings, scopeArgs)})`;
  }
  const segments = splitOutsideParens(trimmed.startsWith(".") ? trimmed.slice(1) : trimmed, ".");
  const argsOf = (segment: string): string[] => {
    const open = segment.indexOf("(");
    if (open < 0) return [];
    const args = splitOutsideParens(segment.slice(open + 1, segment.lastIndexOf(")")), ",");
    return args.map((a) => expandTypeAliases(loader, fileId, aliases, a, scope, budget, bindings, scopeArgs));
  };
  const withArgs = (name: string, args: readonly string[]): string =>
    args.length === 0 ? name : `${name}(${args.join(", ")})`;
  const nameOf = (segment: string): string => {
    const open = segment.indexOf("(");
    return (open < 0 ? segment : segment.slice(0, open)).trim();
  };
  const nodeAt = (path: string): bigint | null => {
    let id: bigint | null = fileId;
    for (const part of path === "" ? [] : path.split(".")) {
      id = loader.lookupChild(id, part);
      if (id === null) return null;
    }
    return id;
  };

  let out = "";
  let curPath: string | null = null;
  const scopeBindings = new Map(bindings);
  // `qualified` names a type from the file scope with its arguments expanded.
  const bindParameters = (qualified: string): void => {
    let id: bigint | null = fileId;
    for (const segment of splitOutsideParens(qualified, ".")) {
      id = loader.lookupChild(id, nameOf(segment));
      if (id === null) return;
      const open = segment.indexOf("(");
      const args =
        open < 0 ? [] : splitOutsideParens(segment.slice(open + 1, segment.lastIndexOf(")")), ",");
      loader.get(id).parameters.forEach((param, i) => {
        scopeBindings.set(param, args[i] ?? "AnyPointer");
      });
    }
  };
  const scopeArgParts = scopeArgs === "" ? [] : splitOutsideParens(scopeArgs, ".");
  for (let k = 0; k < segments.length; k++) {
    const segment = segments[k]!;
    const name = nameOf(segment);
    const searchPaths: string[] = [];
    if (k === 0) {
      const parts = scope === "" ? [] : scope.split(".");
      for (let n = parts.length; n >= 0; n--) searchPaths.push(parts.slice(0, n).join("."));
    } else if (curPath !== null) {
      searchPaths.push(curPath);
    }
    let resolved = false;
    for (const path of searchPaths) {
      // `path` with the arguments of its generic scopes: a prefix of
      // `scopeArgs` for the first segment, and the name so far after it.
      const pathArgs =
        k === 0 ? scopeArgParts.slice(0, path === "" ? 0 : path.split(".").length).join(".") : out;
      const id = nodeAt(path);
      const childId = id === null ? null : loader.lookupChild(id, name);
      if (childId !== null) {
        const args = argsOf(segment);
        loader.get(childId).parameters.forEach((param, i) => {
          scopeBindings.set(param, args[i] ?? "AnyPointer");
        });
        const qualified = withArgs(name, args);
        out = pathArgs === "" ? qualified : `${pathArgs}.${qualified}`;
        curPath = path === "" ? name : `${path}.${name}`;
        resolved = true;
        break;
      }
      const target = aliases.get(path)?.get(name);
      if (target !== undefined) {
        const base = expandTypeAliases(
          loader,
          fileId,
          aliases,
          target,
          path,
          budget,
          scopeBindings,
          pathArgs,
        );
        // The expanded target names the type from the file scope, so it
        // replaces the qualified name before it.
        out = withArgs(base, argsOf(segment));
        bindParameters(out);
        const basePath = splitOutsideParens(base, ".").map(nameOf).join(".");
        curPath = nodeAt(basePath) === null ? null : basePath;
        resolved = true;
        break;
      }
    }
    if (!resolved) {
      const rest = segments.slice(k).join(".");
      return out === "" ? rest : `${out}.${rest}`;
    }
  }
  return out;
}

/**
 * `SchemaLoader.resolveStruct`, and for a name the code generator request
 * cannot resolve, the same name with the `using` aliases of the schema source
 * expanded.
 */
function resolveRootStruct(
  loader: SchemaLoader,
  typeName: string,
  fileId: bigint | undefined,
  schemaPath: string,
): StructSchema {
  try {
    return loader.resolveStruct(typeName, fileId);
  } catch (err) {
    if (!(err instanceof CapnpError) || err.code !== "ARG" || fileId === undefined) throw err;
    let source: string;
    try {
      source = readFileSync(schemaPath, "latin1");
    } catch {
      throw err;
    }
    const expanded = expandTypeAliases(
      loader,
      fileId,
      parseSchemaAliases(source),
      typeName,
      "",
      { left: MAX_ALIAS_EXPANSIONS },
    );
    if (expanded === typeName.trim()) throw err;
    return loader.resolveStruct(expanded, fileId);
  }
}

// ---------------------------------------------------------------------------
// `eval` expression evaluation (models CompilerMain::evalConst)
// ---------------------------------------------------------------------------

interface EvalNamePart {
  readonly ident: string;
  readonly subscripts: readonly number[];
}

function parseEvalPath(expr: string): EvalNamePart[] {
  const trimmed = expr.trim();
  assertCapnp(
    trimmed.length > 0 && !trimmed.endsWith("."),
    "ARG",
    "invalid eval syntax",
  );
  const rawSegments = trimmed.split(".");
  const parts: EvalNamePart[] = [];

  for (const seg of rawSegments) {
    assertCapnp(seg.length > 0, "ARG", "invalid eval syntax");
    const m = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[[0-9]+\])*)$/.exec(seg);
    assertCapnp(m !== null, "ARG", `invalid eval syntax in '${seg}'`);
    const ident = m[1]!;
    const subsRaw = m[2]!;
    const subscripts: number[] = [];
    if (subsRaw.length > 0) {
      const re = /\[([0-9]+)\]/g;
      let sm: RegExpExecArray | null;
      while ((sm = re.exec(subsRaw)) !== null) {
        subscripts.push(Number.parseInt(sm[1]!, 10));
      }
    }
    parts.push({ ident, subscripts });
  }
  return parts;
}

export function evaluateSchemaPath(
  loader: SchemaLoader,
  expr: string,
  fileId?: bigint,
): { value: DynamicValueReader; type: Type } {
  const parts = parseEvalPath(expr);
  assertCapnp(parts.length > 0, "ARG", "invalid eval syntax");

  let scopeId =
    fileId ??
    loader.requestedFiles()[0]?.id ??
    loader.allNodes().find((n) => n.which === "file")?.id;
  if (scopeId === undefined) {
    throw new CapnpError("ARG", `'${parts[0]!.ident}' is not defined.`);
  }

  let pos = 0;
  let stoppedAtSubscript = false;
  for (; pos < parts.length; pos++) {
    const childId = loader.lookupChild(scopeId, parts[pos]!.ident);
    if (childId !== null) {
      scopeId = childId;
      if (parts[pos]!.subscripts.length > 0) {
        stoppedAtSubscript = true;
        break;
      }
    } else {
      break;
    }
  }

  const declSchema = loader.get(scopeId);
  let value: DynamicValueReader;
  let valueType: Type;

  if (declSchema.which === "const") {
    const c = declSchema.asConst();
    value = DynamicValue.fromConst(c);
    valueType = c.getType();
  } else if (declSchema.which === "struct") {
    if (pos === parts.length) {
      throw new CapnpError(
        "ARG",
        `'${declSchema.getShortDisplayName()}' cannot be evaluated.`,
      );
    }
    const st = declSchema.asStruct();
    value = DynamicValueReader.fromStruct(DynamicStruct.empty(st));
    valueType = st.asType();
  } else {
    if (stoppedAtSubscript) {
      throw new CapnpError(
        "ARG",
        `'${declSchema.getShortDisplayName()}' is not a list.`,
      );
    }
    if (pos < parts.length) {
      throw new CapnpError("ARG", `'${parts[pos]!.ident}' is not defined.`);
    }
    throw new CapnpError(
      "ARG",
      `'${declSchema.getShortDisplayName()}' cannot be evaluated.`,
    );
  }

  for (; pos < parts.length; pos++) {
    const part = parts[pos]!;
    if (!stoppedAtSubscript) {
      const prevName = pos > 0 ? parts[pos - 1]!.ident : declSchema.getShortDisplayName();
      assertCapnp(
        value.getType() === DynamicValueType.STRUCT,
        "ARG",
        `'${prevName}' is not a struct.`,
      );
      const st = value.asStruct();
      const field = st.getSchema().findFieldByName(part.ident);
      assertCapnp(
        field !== null,
        "ARG",
        `'${prevName}' has no member '${part.ident}'.`,
      );
      value = st.get(field);
      valueType = field.getType();
    }

    for (let i = 0; i < part.subscripts.length; i++) {
      const sub = part.subscripts[i]!;
      assertCapnp(
        value.getType() === DynamicValueType.LIST,
        "ARG",
        `'${part.ident}' is not a list.`,
      );
      const lv = value.asList();
      assertCapnp(
        sub >= 0 && sub < lv.size(),
        "BOUNDS",
        `'${part.ident}[${part.subscripts.slice(0, i + 1).join("][")}]' is out-of-bounds.`,
      );
      value = lv.get(sub);
      valueType = valueType.asList().getElementType();
    }

    stoppedAtSubscript = false;
  }

  return { value, type: valueType };
}

export function formatEvaluatedValue(
  value: DynamicValueReader,
  type: Type,
  format: WireFormat,
  opts?: WriteFormatOptions,
): Uint8Array {
  const pretty = !(opts?.short ?? false);
  if (format === "text") {
    const codec = new TextCodec({ prettyPrint: pretty, readCapabilities: false });
    const text = codec.encodeBytes(value, type);
    const out = new Uint8Array(text.byteLength + 1);
    out.set(text);
    out[text.byteLength] = 0x0a;
    return out;
  }

  assertCapnp(
    value.getType() === DynamicValueType.STRUCT,
    "ARG",
    `not a struct; '${format}' output is only available on structs`,
  );
  const st: DynamicStructReader = value.asStruct();
  const b = new MessageBuilder();
  setDynamicRoot(b, st);
  const msg = Message.fromFlat(b.toFlat(), CLI_READ_LIMITS);
  return writeMessageInFormat(msg, format, st.getSchema(), opts);
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Entry Point
// ---------------------------------------------------------------------------

export interface CliIo {
  stdin?: Uint8Array;
  stdout?: (chunk: Uint8Array) => void;
  stderr?: (message: string) => void;
}

const HELP_TEXT = `Usage: capnp-ts <command> [<option>...] [<arg>...]

Commands:
  encode   Encode text-format Cap'n Proto messages from stdin to binary.
  decode   Decode binary Cap'n Proto messages from stdin to text format.
  convert  Convert messages between binary, packed, flat, flat-packed, canonical, text, and json.
  eval     Evaluate a const or field default expression from a schema.

Options (the commands that accept each one are in brackets):
  -I<dir>, --import-path=<dir>   Add import search directory for .capnp files
  --no-standard-import           Disable default import search paths
  --cgr                          Treat <schema> as a precompiled CodeGeneratorRequest
  -p, --packed                   Use packed framing [encode, decode, eval]
  --flat                         Use single-segment unframed format [encode, decode, eval]
  -b, --binary                   Output standard binary format [eval]
  -o<fmt>, --output=<fmt>        Output format [eval] (default: text)
  --short                        Single-line compact output for text or json [decode, convert, eval]
  --segment-size=<n>             Max words per builder segment [encode, convert]
  --quiet                        Skip the input format plausibility check [decode, convert]
  --verbose                      Accepted for compatibility; has no effect
  --help                         Show help
  --version                      Show version
`;

type CliCommand = "encode" | "decode" | "convert" | "eval";

interface ParsedCliFlags {
  command: CliCommand | null;
  importPaths: string[];
  noStandardImport: boolean;
  cgr: boolean;
  packed: boolean;
  binary: boolean;
  flat: boolean;
  short: boolean;
  quiet: boolean;
  verbose: boolean;
  help: boolean;
  version: boolean;
  outputFormat: WireFormat | null;
  segmentSize: number;
  positionals: string[];
}

/** A usage error, which capnp reports through kj's `MainBuilder`. */
class CliUsageError extends Error {
  readonly program: string;

  constructor(program: string, message: string) {
    super(message);
    this.program = program;
  }

  render(): string {
    return `${this.program}: ${this.message}\nTry '${this.program} --help' for more information.`;
  }
}

interface CliOption {
  readonly long: string;
  readonly short?: string;
  readonly commands: readonly (CliCommand | null)[] | "all";
  /** Returns an error, as a kj `Validity` would, or null. */
  readonly apply: (res: ParsedCliFlags, arg: string) => string | null;
  readonly takesArg?: boolean;
}

/** strtol(s, &end, 0) with the whole string consumed. */
function parseCInteger(s: string): number | null {
  const m = /^[\t\n\v\f\r ]*([+-]?)(?:0[xX]([0-9a-fA-F]+)|(0[0-7]*)|([1-9][0-9]*))$/.exec(s);
  if (m === null) return null;
  const mag =
    m[2] !== undefined
      ? Number.parseInt(m[2], 16)
      : m[3] !== undefined
        ? Number.parseInt(m[3], 8)
        : Number.parseInt(m[4]!, 10);
  return m[1] === "-" ? -mag : mag;
}

// The option tables of `capnp` 1.6.1 and its subcommands.
const CLI_OPTIONS: readonly CliOption[] = [
  { long: "verbose", commands: "all", apply: (r) => ((r.verbose = true), null) },
  { long: "version", commands: "all", apply: (r) => ((r.version = true), null) },
  {
    long: "import-path",
    short: "I",
    commands: "all",
    takesArg: true,
    apply: (r, dir) => (r.importPaths.push(dir), null),
  },
  {
    long: "no-standard-import",
    commands: "all",
    apply: (r) => ((r.noStandardImport = true), null),
  },
  { long: "cgr", commands: "all", apply: (r) => ((r.cgr = true), null) },
  {
    long: "flat",
    commands: ["encode", "decode", "eval"],
    apply: (r) => {
      if (r.binary) return "cannot be used with --binary";
      r.flat = true;
      return null;
    },
  },
  {
    long: "packed",
    short: "p",
    commands: ["encode", "decode", "eval"],
    apply: (r) => {
      if (r.binary) return "cannot be used with --binary";
      r.packed = true;
      return null;
    },
  },
  {
    long: "binary",
    short: "b",
    commands: ["eval"],
    apply: (r) => {
      if (r.packed) return "cannot be used with --packed";
      if (r.flat) return "cannot be used with --flat";
      r.binary = true;
      return null;
    },
  },
  {
    long: "short",
    commands: ["decode", "convert", "eval"],
    apply: (r) => ((r.short = true), null),
  },
  {
    long: "quiet",
    commands: ["decode", "convert"],
    apply: (r) => ((r.quiet = true), null),
  },
  {
    long: "segment-size",
    commands: ["encode", "convert"],
    takesArg: true,
    apply: (r, raw) => {
      if (r.flat) return "cannot be used with --flat";
      const n = parseCInteger(raw);
      if (n === null) return "not an integer";
      // capnp stores the size in an unsigned int; capnp-ts refuses sizes that would wrap.
      if (n < 0 || n > 0xffffffff) return "out of range";
      r.segmentSize = n;
      return null;
    },
  },
  {
    long: "output",
    short: "o",
    commands: ["eval"],
    takesArg: true,
    apply: (r, name) => {
      const f = parseWireFormat(name);
      if (f === null) return `unknown format: ${name}`;
      r.outputFormat = f;
      return null;
    },
  },
];

const CLI_COMMANDS: readonly CliCommand[] = ["encode", "decode", "convert", "eval"];

/**
 * Parses argv the way kj's `MainBuilder` does: options run in order, each
 * command level has its own option table, and `--help` or `--version` stops
 * parsing at once.
 */
function parseFlags(argv: readonly string[]): ParsedCliFlags {
  const res: ParsedCliFlags = {
    command: null,
    importPaths: [],
    noStandardImport: false,
    cgr: false,
    packed: false,
    binary: false,
    flat: false,
    short: false,
    quiet: false,
    verbose: false,
    help: false,
    version: false,
    outputFormat: null,
    segmentSize: 0,
    positionals: [],
  };
  let program = "capnp-ts";
  const options = () =>
    CLI_OPTIONS.filter((o) => o.commands === "all" || o.commands.includes(res.command));
  const fail = (message: string): never => {
    throw new CliUsageError(program, message);
  };
  const isOptionLike = (s: string) => s.startsWith("-") && s.length > 1;

  for (let i = 0; i < argv.length; i++) {
    const param = argv[i]!;
    if (param === "--") {
      res.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (param.startsWith("--")) {
      const eq = param.indexOf("=");
      const name = eq < 0 ? param.slice(2) : param.slice(2, eq);
      const option = options().find((o) => o.long === name);
      if (option === undefined) {
        if (param === "--help") {
          res.help = true;
          return res;
        }
        fail(`--${name}: unrecognized option`);
      } else if (option.takesArg) {
        let error: string | null;
        if (eq >= 0) {
          error = option.apply(res, param.slice(eq + 1));
          if (error !== null) fail(`${param}: ${error}`);
        } else if (i + 1 < argv.length && !isOptionLike(argv[i + 1]!)) {
          const arg = argv[++i]!;
          error = option.apply(res, arg);
          if (error !== null) fail(`${param}=${arg}: ${error}`);
        } else {
          fail(`--${name}: missing argument`);
        }
      } else if (eq >= 0) {
        fail(`--${name}: option does not accept an argument`);
      } else {
        const error = option.apply(res, "");
        if (error !== null) fail(`${param}: ${error}`);
      }
      if (res.version) return res;
    } else if (isOptionLike(param)) {
      for (let j = 1; j < param.length; j++) {
        const c = param[j]!;
        const option = options().find((o) => o.short === c);
        if (option === undefined) fail(`-${c}: unrecognized option`);
        else if (option.takesArg) {
          let arg: string;
          if (j + 1 < param.length) arg = param.slice(j + 1);
          else if (i + 1 < argv.length && !isOptionLike(argv[i + 1]!)) arg = argv[++i]!;
          else fail(`-${c}: missing argument`);
          const error = option.apply(res, arg!);
          if (error !== null) fail(`-${c} ${arg!}: ${error}`);
          break;
        } else {
          const error = option.apply(res, "");
          if (error !== null) fail(`-${c}: ${error}`);
        }
      }
    } else if (res.command === null) {
      const cmd = CLI_COMMANDS.find((c) => c === param);
      if (cmd !== undefined) {
        res.command = cmd;
        program = `capnp-ts ${cmd}`;
      } else if (param === "help") {
        const topic = argv[i + 1];
        if (topic !== undefined && !CLI_COMMANDS.some((c) => c === topic)) {
          fail(`${topic}: unknown command`);
        }
        res.help = true;
        return res;
      } else {
        fail(`${param}: unknown command`);
      }
    } else {
      res.positionals.push(param);
    }
  }

  if (res.command === null) fail("missing command");
  const titles =
    res.command === "eval"
      ? ["<schema-file>", "<name>"]
      : res.command === "convert"
        ? ["<from>:<to>"]
        : ["<schema-file>", "<type>"];
  const maxArgs = res.command === "convert" ? 3 : 2;
  if (res.positionals.length < titles.length) {
    fail(`missing argument ${titles[res.positionals.length]}`);
  }
  if (res.positionals.length > maxArgs) {
    fail(`${res.positionals[maxArgs]}: too many arguments`);
  }
  return res;
}

function deprecatedFormat(flags: ParsedCliFlags, fallback: WireFormat): WireFormat {
  if (flags.binary) return "binary";
  if (flags.flat && flags.packed) return "flat-packed";
  if (flags.flat) return "flat";
  if (flags.packed) return "packed";
  return fallback;
}

/** Standard input, or `io.stdin` when given, read in pieces. */
function openStdin(io: CliIo | undefined): InputQueue {
  return new InputQueue(io?.stdin !== undefined ? new ArraySource(io.stdin) : new FdSource(0));
}

/**
 * `capnp` calls `BufferedInputStream::getReadBuffer()` before converting.
 * An empty stream throws "Premature EOF" unless `--quiet` skipped that check.
 */
function assertStdinPresent(input: InputQueue, quiet: boolean): void {
  if (!quiet && !input.hasAtLeast(1)) {
    throw new CapnpError("FRAMING", "Premature EOF");
  }
}

export async function runCli(
  argv: readonly string[],
  io?: CliIo,
): Promise<number> {
  const writeOut = io?.stdout ?? ((chunk: Uint8Array) => writeFdSync(1, chunk));
  const writeErr = io?.stderr ?? ((msg: string) => writeFdSync(2, UTF8_ENC.encode(`${msg}\n`)));

  let command: string | null = null;
  try {
    const flags = parseFlags(argv);
    command = flags.command;
    if (flags.help) {
      writeOut(UTF8_ENC.encode(HELP_TEXT));
      return 0;
    }
    if (flags.version) {
      writeOut(UTF8_ENC.encode("capnp-ts 0.3.0\n"));
      return 0;
    }

    const cmd = flags.command;
    const args = flags.positionals;
    let compileErrors = false;
    const lazyFor = (name: string, reportMissingIds = true): LazyCompile => ({
      name,
      reportMissingIds,
      onErrors: (lines) => {
        compileErrors = true;
        writeErr(lines);
      },
    });
    const withCompileStatus = (code: number) => (compileErrors ? 1 : code);

    if (cmd === "encode") {
      const to = deprecatedFormat(flags, "binary");
      const { loader, fileId } = loadSchema(args[0]!, flags, lazyFor(args[1]!));
      const rootSchema = resolveRootStruct(loader, args[1]!, fileId, args[0]!);
      const input = openStdin(io);
      assertStdinPresent(input, false);
      return withCompileStatus(writeConvertedStream(
        input,
        "text",
        to,
        rootSchema,
        { segmentSize: flags.segmentSize },
        writeOut,
        writeErr,
      ));
    }

    if (cmd === "decode") {
      const from = deprecatedFormat(flags, "binary");
      const { loader, fileId } = loadSchema(args[0]!, flags, lazyFor(args[1]!));
      const rootSchema = resolveRootStruct(loader, args[1]!, fileId, args[0]!);
      const input = openStdin(io);
      assertStdinPresent(input, flags.quiet);
      return withCompileStatus(writeConvertedStream(
        input,
        from,
        "text",
        rootSchema,
        { short: flags.short, quiet: flags.quiet },
        writeOut,
        writeErr,
      ));
    }

    if (cmd === "convert") {
      assertCapnp(
        args.length !== 2,
        "ARG",
        "usage: capnp-ts convert [<option>...] <from>:<to> [<schema-file> <type>]",
      );
      const spec = args[0]!;
      const colon = spec.indexOf(":");
      assertCapnp(
        colon > 0 && colon < spec.length - 1,
        "ARG",
        "invalid conversion spec; expected <from>:<to>",
      );
      const from = parseWireFormat(spec.slice(0, colon));
      const to = parseWireFormat(spec.slice(colon + 1));
      assertCapnp(from !== null, "ARG", `unknown format '${spec.slice(0, colon)}'`);
      assertCapnp(to !== null, "ARG", `unknown format '${spec.slice(colon + 1)}'`);

      let rootSchema: StructSchema | undefined;
      if (formatNeedsSchema(from) || formatNeedsSchema(to)) {
        assertCapnp(
          args.length === 3,
          "ARG",
          `conversion '${spec}' requires <schema-file> and <type>`,
        );
        const { loader, fileId } = loadSchema(args[1]!, flags, lazyFor(args[2]!));
        rootSchema = resolveRootStruct(loader, args[2]!, fileId, args[1]!);
      } else if (args.length === 3) {
        const { loader, fileId } = loadSchema(args[1]!, flags, lazyFor(args[2]!));
        rootSchema = resolveRootStruct(loader, args[2]!, fileId, args[1]!);
      }

      const input = openStdin(io);
      assertStdinPresent(input, flags.quiet);
      return withCompileStatus(writeConvertedStream(
        input,
        from,
        to,
        rootSchema,
        { short: flags.short, segmentSize: flags.segmentSize, quiet: flags.quiet },
        writeOut,
        writeErr,
      ));
    }

    if (cmd === "eval") {
      // `capnp` applies -b, -p and --flat after -o, whatever their order.
      const outFmt = deprecatedFormat(flags, flags.outputFormat ?? "text");

      const { loader, fileId } = loadSchema(args[0]!, flags, lazyFor(args[1]!, false));
      const { value, type } = evaluateSchemaPath(loader, args[1]!, fileId);
      const out = formatEvaluatedValue(value, type, outFmt, {
        short: flags.short,
        segmentSize: flags.segmentSize,
        annotations: "layoutOnly",
      });
      writeOut(out);
      return withCompileStatus(0);
    }
    throw new Error(`unhandled command '${cmd}'`);
  } catch (err) {
    if (err instanceof CliUsageError) {
      writeErr(err.render());
      return 1;
    }
    if (err instanceof ImplausibleInputError) {
      writeErr(new CliUsageError(`capnp-ts ${command}`, err.message).render());
      return 1;
    }
    // kj prints the exception without a `stack:` line when it has no trace.
    if (err instanceof TextFatalError) {
      writeErr(`*** Uncaught exception ***\n${err.message}`);
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`capnp-ts: ${msg}`);
    return 1;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  return runCli(argv);
}
