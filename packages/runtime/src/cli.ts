/**
 * CLI implementation for `capnp-ts`: `encode`, `decode`, `convert`, and `eval`.
 *
 * Supports all seven `capnp convert` formats (`binary`, `packed`, `flat`,
 * `flat-packed`, `canonical`, `text`, `json`) in every direction, multi-message
 * streams, precompiled `.cgr.bin` schemas, and `.capnp` source schemas via
 * `capnp compile -o-`.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, parse as parsePath, relative, resolve, sep } from "node:path";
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
import { type Schema, SchemaLoader, StructSchema, Type } from "./schema.ts";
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

/** The absolute path `file` under `dir`. */
function mirroredPath(dir: string, file: string): string {
  return resolve(dir, relative(parsePath(file).root, file));
}

type CompileResult =
  | { ok: true; stdout: Buffer; stderr: string }
  | { ok: false; stderr: string };

function runCapnpCompile(args: readonly string[], cwd?: string): CompileResult {
  const proc = spawnSync("capnp", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (proc.error) {
    throw new CapnpError(
      "UNSUPPORTED",
      `failed to execute 'capnp compile': ${proc.error.message}`,
    );
  }
  const errText = proc.stderr ? proc.stderr.toString("utf-8").trim() : "";
  if (proc.status !== 0) {
    return {
      ok: false,
      stderr: errText || `capnp compile exited with status ${proc.status}`,
    };
  }
  return { ok: true, stdout: proc.stdout, stderr: errText };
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

const SAME_FILE_WARNING = /: warning: Found exactly the same source file mapped at two different paths\./;

const MISSING_FILE_ID_LINE =
  /^(.+?):1:1: error: File does not declare an ID\.  I've generated one for you\.  Add this line to your file: (@0x[0-9a-f]+);$/;
const IMPORT_OR_STRING =
  /#[^\n]*|"(?:[^"\\\n]|\\.)*"|`[^\r\n]*|\b((?:import|embed)(?:[ \t\n\v\f\r]|\u00ef\u00bb\u00bf|#[^\n]*\n)*)"((?:[^"\\\n]|\\.)*)"/g;
const ERROR_LINE = /^(.+?):(\d+):(\d+)(?:-(\d+))?: error: (.*)$/;
const PARSE_ERROR = /: error: Parse error[.:]/;
/** A line `capnp compile` prints that does not make it fail. */
const WARNING_LINE = /: warning: /;

function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A path as `capnp` prints it: from the working directory when it is inside it. */
function shownPath(path: string): string {
  const cwd = process.cwd();
  return isWithin(path, cwd) && path !== cwd ? relative(cwd, path) : path;
}

/**
 * The directory `capnp` resolves the relative imports of a file named on the
 * command line from, and which they may not leave: the working directory
 * when the file is inside it, otherwise the root.
 */
function startingDirectory(path: string): string {
  const cwd = process.cwd();
  return isWithin(path, cwd) ? cwd : sep;
}

/**
 * The path a copy imports or embeds in place of a relative path that leaves
 * its starting directory. It has no `..` for `capnp` to fold, and no file
 * has it, so `capnp` fails where the original path would fail.
 */
const ESCAPE_IMPORT_PREFIX = `/__capnp_ts_escape_${randomBytes(8).toString("hex")}__/`;

/** Whether relative import `path` of a file in `dir` leaves `base`, folding `..` as `kj::Path` does. */
function escapesStart(dir: string, base: string, path: string): boolean {
  const rel = relative(base, dir);
  if (rel !== "" && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return true;
  let depth = rel === "" ? 0 : rel.split(sep).length;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") depth++;
    else if (depth-- === 0) return true;
  }
  return false;
}

function encodeCapnpImportPath(utf8Path: string): string {
  return Buffer.from(utf8Path, "utf8")
    .toString("latin1")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "'": "'",
  '"': '"',
  "\\": "\\",
  "?": "?",
};

/**
 * The path a string literal of a source read as latin1 names, with the
 * escapes of `kj::parse::doubleQuotedString`, or null when an escape is one
 * `capnp` does not parse.
 */
function decodeCapnpImportPath(raw: string): string | null {
  let bad = false;
  const unescaped = raw.replace(/\\(x[0-9A-Fa-f]{2}|[0-7]{1,3}|.)/gs, (_, esc: string) => {
    if (esc.length > 1 && esc[0] === "x") return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
    if (/^[0-7]/.test(esc)) return String.fromCharCode(Number.parseInt(esc, 8) & 0xff);
    const ch = SIMPLE_ESCAPES[esc];
    if (ch === undefined) bad = true;
    return ch ?? "";
  });
  return bad ? null : Buffer.from(unescaped, "latin1").toString("utf8");
}

/** An `import` or `embed` in a schema source and the file it names. */
interface ImportRef {
  readonly index: number;
  readonly length: number;
  readonly keyword: string;
  readonly path: string;
  /** The file, or null when it does not exist or is outside `base`. */
  readonly target: string | null;
  /** The directory the relative imports of `target` may not leave. */
  readonly base: string;
  /** True when a relative path navigates above `base`. */
  readonly escapesBase: boolean;
}

/**
 * The imports and embeds of a schema source. `capnp` looks a `/` path up in
 * the import path and resolves any other path from the importing file, but
 * not past the directory it started from.
 */
function scanImports(
  source: string,
  file: string,
  base: string,
  includes: readonly string[],
): ImportRef[] {
  const out: ImportRef[] = [];
  for (const m of source.matchAll(IMPORT_OR_STRING)) {
    const [match, keyword, rawPath] = m;
    if (keyword === undefined || rawPath === undefined) continue;
    const decoded = decodeCapnpImportPath(rawPath);
    const path = decoded ?? rawPath;
    let target: string | null = null;
    let targetBase = base;
    let escapesBase = false;
    // A literal `capnp` cannot lex has no target and stays as written.
    if (decoded !== null && path.startsWith("/")) {
      escapesBase = escapesStart(sep, sep, path.slice(1));
      for (const dir of escapesBase ? [] : includes) {
        const candidate = resolve(dir, path.slice(1));
        if (existsSync(candidate)) {
          target = candidate;
          targetBase = resolve(dir);
          break;
        }
      }
    } else if (decoded !== null) {
      const candidate = resolve(dirname(file), path);
      escapesBase = escapesStart(dirname(file), base, path);
      if (!escapesBase && existsSync(candidate)) target = candidate;
    }
    out.push({ index: m.index!, length: match.length, keyword, path, target, base: targetBase, escapesBase });
  }
  return out;
}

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
    for (const [, keyword, rawPath] of source.matchAll(IMPORT_OR_STRING)) {
      if (keyword === undefined || rawPath === undefined || !keyword.startsWith("import")) continue;
      const path = decodeCapnpImportPath(rawPath);
      if (path === null) continue;
      if (path.startsWith("/")) {
        for (const dir of includes) pending.push(joinPath(dir, path.slice(1)));
      } else {
        pending.push(resolve(dirname(file), path));
      }
    }
  }
  return seen.size;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * The statements of a schema source as the `capnp` lexer splits them, each
 * ending at a `;` or with a `{ }` block, at every nesting level. Null when
 * the lexer fails, which loses the whole file: an unterminated string, an
 * unbalanced bracket, or a statement left open at a `}` or at the end.
 */
function lexStatements(source: string): Span[] | null {
  const out: Span[] = [];
  const brackets: string[] = [];
  const starts: number[] = [-1];
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "#") {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
      continue;
    }
    if (/\s/.test(c)) continue;
    const inBlock = brackets.length === 0 || brackets[brackets.length - 1] === "{";
    const level = starts.length - 1;
    if (inBlock && starts[level]! < 0 && c !== "}") starts[level] = i;
    if (c === '"') {
      for (i++; ; i++) {
        if (i >= source.length || source[i] === "\n") return null;
        if (source[i] === "\\") i++;
        else if (source[i] === '"') break;
      }
    } else if (c === "`") {
      while (i + 1 < source.length && source[i + 1] !== "\n" && source[i + 1] !== "\r") i++;
    } else if (c === "(" || c === "[") {
      brackets.push(c);
    } else if (c === ")" || c === "]") {
      if (brackets.pop() !== (c === ")" ? "(" : "[")) return null;
    } else if (!inBlock) {
      if (c === ";" || c === "{" || c === "}") return null;
    } else if (c === ";") {
      out.push({ start: starts[level]!, end: i + 1 });
      starts[level] = -1;
    } else if (c === "{") {
      brackets.push(c);
      starts.push(-1);
    } else if (c === "}") {
      if (level === 0 || starts[level]! >= 0) return null;
      brackets.pop();
      starts.pop();
      out.push({ start: starts[level - 1]!, end: i + 1 });
      starts[level - 1] = -1;
    }
  }
  return brackets.length === 0 && starts[0]! < 0 ? out : null;
}

function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

/** `source` with the characters of `spans` but its line breaks replaced by spaces. */
function blankSpans(source: string, spans: Iterable<Span>): string {
  let out = source;
  for (const s of spans) {
    out = out.slice(0, s.start) + out.slice(s.start, s.end).replace(/[^\n]/g, " ") + out.slice(s.end);
  }
  return out;
}

const ANNOTATION_TOKEN = /\s*(?:(import\s*"(?:[^"\\\n]|\\.)*")|([A-Za-z_]\w*)|(\.)|(\())/y;

/** The end of the parenthesised group that opens at `start`, skipping strings and comments. */
function groupEnd(source: string, start: number): number {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "#") {
      const eol = source.indexOf("\n", i);
      i = eol < 0 ? source.length : eol;
    } else if (ch === '"') {
      for (i++; i < source.length && source[i] !== '"' && source[i] !== "\n"; i++) {
        if (source[i] === "\\") i++;
      }
    } else if (ch === "(" || ch === "[") {
      depth++;
    } else if (ch === ")" || ch === "]") {
      if (--depth === 0) return i + 1;
    }
  }
  return source.length;
}

/**
 * `source` with its annotation applications blanked, as `capnp encode`,
 * `decode` and `convert` to and from text and binary formats skip them.
 * An application that is a statement of its own loses its `;` too.
 */
function blankAnnotations(source: string): string {
  const spans: Span[] = [];
  let statementStart = true;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "#") {
      const eol = source.indexOf("\n", i);
      i = eol < 0 ? source.length : eol;
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (ch === '"') {
      for (i++; i < source.length && source[i] !== '"' && source[i] !== "\n"; i++) {
        if (source[i] === "\\") i++;
      }
      statementStart = false;
      continue;
    }
    if (ch !== "$") {
      statementStart = ch === ";" || ch === "{" || ch === "}";
      continue;
    }
    let end = i + 1;
    let wantName = true;
    for (;;) {
      ANNOTATION_TOKEN.lastIndex = end;
      const m = ANNOTATION_TOKEN.exec(source);
      if (m === null) break;
      if (m[4] !== undefined) {
        end = groupEnd(source, end + m[0].length - 1);
        wantName = false;
      } else if (m[3] !== undefined) {
        end += m[0].length;
        wantName = true;
      } else if (wantName) {
        end += m[0].length;
        wantName = false;
      } else {
        break;
      }
    }
    if (statementStart) {
      const semi = /\s*;/y;
      semi.lastIndex = end;
      if (semi.exec(source) !== null) end = semi.lastIndex;
    }
    spans.push({ start: i, end });
    i = end - 1;
  }
  return blankSpans(source, spans);
}

/**
 * Copies of schema files for `capnp compile`, which requires file IDs and
 * stops at a parse error, where `capnp eval`, `encode`, `decode` and
 * `convert` do not. A copy can get the ID `capnp` suggested, written in
 * front of line 1, and other text with the same line and column positions.
 * Files that import a copy are copied too, so that they import the copy.
 */
class SchemaCopies {
  /** The ID `capnp` suggested for each file without one. */
  readonly ids = new Map<string, string>();
  /** Text in place of a file's own; it may name a file that does not exist. */
  readonly sources = new Map<string, string>();
  /** Rewrites the text of `top` each time the copies are written. */
  topText: ((source: string) => string) | null = null;
  /** Rewrites the text of other files each time the copies are written. */
  readonly fileText = new Map<string, (source: string) => string>();
  /** Rewrites the text of every file; all files are copied when it is set. */
  allText: ((source: string) => string) | null = null;
  /**
   * Copies a file once for each directory its imports start from, as
   * `capnp` loads it once for each path it is imported by.
   */
  splitBases = false;
  private readonly copies = new Map<string, string>();
  private readonly copied = new Set<string>();
  private readonly originals = new Map<string, string>();
  private readonly dropped = new Set<string>();
  private readonly mirrors = new Map<string, string>();
  private readonly linked = new Set<string>();
  private readonly embeds = new Set<string>();
  private graph = new Map<string, readonly ImportRef[]>();
  /** The directory the copies are written in and compiled from. */
  readonly tmp: string;
  private readonly includes: readonly string[];
  readonly top: string;

  constructor(tmp: string, includes: readonly string[], top: string) {
    this.tmp = tmp;
    this.includes = includes;
    this.top = top;
  }

  /** The text of `file` before `topText`. */
  baseSource(file: string): string {
    return this.sources.get(file) ?? readFileSync(file, "latin1");
  }

  private source(file: string): string {
    const text = this.baseSource(file);
    const rewrite = file === this.top ? this.topText : this.fileText.get(file);
    const own = rewrite != null ? rewrite(text) : text;
    return this.allText === null ? own : this.allText(own);
  }

  /**
   * Writes the copies that compiling `entry` needs and returns the file to
   * compile, or null when a copy cannot be written. A copy sits at its
   * file's absolute path under a mirror directory, one per starting
   * directory with `splitBases`. Every file a copy reaches by a relative
   * path is in the mirror too, as a link to the original file when it is
   * not copied, so relative paths resolve as they do from the original, a
   * missing file is missing, and 2 paths to 1 file stay 1 file. An embed
   * reads a copy of its file outside the mirror. A `/` path keeps its text,
   * found in the import path as `capnp` finds it, unless its file is copied.
   */
  write(entry: string, base: string): string | null {
    const key = (file: string, fileBase: string): string => (this.splitBases ? `${file}\n${fileBase}` : file);
    const files = new Map<string, { file: string; fileBase: string; source: string; imports: ImportRef[] }>();
    const pending: [string, string][] = [[entry, base]];
    while (pending.length > 0) {
      const [file, fileBase] = pending.pop()!;
      if (files.has(key(file, fileBase))) continue;
      let source: string;
      try {
        source = this.source(file);
      } catch {
        continue;
      }
      const imports = scanImports(source, file, fileBase, this.includes);
      files.set(key(file, fileBase), { file, fileBase, source, imports });
      for (const ref of imports) {
        if (ref.target !== null && ref.keyword.startsWith("import")) pending.push([ref.target, ref.base]);
      }
    }
    this.graph = new Map([...files.values()].map(({ file, imports }) => [file, imports]));
    const imported = (ref: ImportRef): string | null =>
      ref.keyword.startsWith("import") && ref.target !== null ? key(ref.target, ref.base) : null;
    const relativeTarget = (ref: ImportRef): string | null =>
      ref.target !== null && !ref.path.startsWith("/") ? key(ref.target, ref.base) : null;
    const copied = new Set(
      [...files].filter(
        ([, { file: f, imports }]) =>
          this.allText !== null ||
          this.ids.has(f) ||
          this.sources.has(f) ||
          this.fileText.has(f) ||
          (f === this.top && this.topText !== null) ||
          imports.some((ref) => ref.escapesBase),
      ).map(([k]) => k),
    );
    for (let grew = true; grew; ) {
      grew = false;
      for (const [k, { imports }] of files) {
        const needs = (ref: ImportRef): boolean => copied.has(imported(ref) ?? relativeTarget(ref) ?? "");
        if (copied.has(k) || !imports.some(needs)) continue;
        copied.add(k);
        grew = true;
      }
    }
    const mirrored = new Set(copied);
    for (let grew = true; grew; ) {
      grew = false;
      for (const k of mirrored) {
        for (const ref of files.get(k)!.imports) {
          const target = imported(ref);
          if (target === null || ref.path.startsWith("/") || mirrored.has(target) || !files.has(target)) continue;
          mirrored.add(target);
          grew = true;
        }
      }
    }
    const mirror = (fileBase: string): string => {
      let dir = this.mirrors.get(this.splitBases ? fileBase : "");
      if (dir === undefined) {
        dir = joinPath(this.tmp, `m${this.mirrors.size}`);
        this.mirrors.set(this.splitBases ? fileBase : "", dir);
      }
      return dir;
    };
    try {
      for (const k of mirrored) {
        const { file, fileBase } = files.get(k)!;
        const path = mirroredPath(mirror(fileBase), file);
        this.originals.set(path, file);
        if (copied.has(k)) {
          this.copies.set(k, path);
          this.copied.add(file);
        } else {
          this.link(file, path);
        }
      }
      for (const k of mirrored) {
        const { fileBase, imports } = files.get(k)!;
        for (const ref of imports) {
          const target = relativeTarget(ref);
          if (target === null || mirrored.has(target) || (copied.has(k) && !ref.keyword.startsWith("import"))) continue;
          this.link(ref.target!, mirroredPath(mirror(fileBase), ref.target!));
        }
      }
      for (const k of copied) {
        const { file, source, imports } = files.get(k)!;
        const copy = this.copies.get(k)!;
        let text = "";
        let at = 0;
        for (const ref of imports) {
          const target = imported(ref);
          let rewritten: string | null = null;
          if (ref.escapesBase) {
            rewritten = `${ESCAPE_IMPORT_PREFIX}${ref.index}.capnp`;
          } else if (target !== null && copied.has(target) && ref.path.startsWith("/")) {
            rewritten = relative(dirname(copy), this.copies.get(target)!).split(sep).join("/");
          } else if (ref.target !== null && !ref.keyword.startsWith("import") && !ref.path.startsWith("/")) {
            const embedded = this.embedded(ref.target);
            if (embedded !== null) rewritten = relative(dirname(copy), embedded).split(sep).join("/");
          }
          text += source.slice(at, ref.index);
          if (rewritten !== null) {
            text += `${ref.keyword}"${encodeCapnpImportPath(rewritten)}"`;
          } else {
            text += source.slice(ref.index, ref.index + ref.length);
          }
          at = ref.index + ref.length;
        }
        text += source.slice(at);
        const id = this.ids.get(file);
        this.linked.delete(copy);
        this.place(copy);
        writeFileSync(copy, id === undefined ? text : `${id}; ${text}`, { encoding: "latin1", flag: "wx" });
      }
    } catch {
      return null;
    }
    return this.copies.get(key(entry, base)) ?? entry;
  }

  /**
   * Makes the directory of `path`, a path under the copies' directory, and
   * removes what is at `path`, so that a write cannot follow a link.
   */
  private place(path: string): void {
    if (!path.startsWith(this.tmp + sep)) throw new Error(`not under ${this.tmp}: ${path}`);
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
  }

  /** Puts a link to `file`, a regular file, at `path` in a mirror, unless one is there. */
  private link(file: string, path: string): void {
    if (this.linked.has(path)) return;
    try {
      if (!statSync(file).isFile()) return;
    } catch {
      return;
    }
    this.place(path);
    try {
      symlinkSync(file, path);
    } catch {
      writeFileSync(path, readFileSync(file), { flag: "wx" });
    }
    this.linked.add(path);
  }

  /** A copy of the file an embed reads, or null when it cannot be read. */
  private embedded(file: string): string | null {
    const path = mirroredPath(joinPath(this.tmp, "embeds"), file);
    if (this.embeds.has(path)) return path;
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      return null;
    }
    this.place(path);
    writeFileSync(path, bytes, { flag: "wx" });
    this.embeds.add(path);
    return path;
  }

  /**
   * Whether a file the last copies import is imported by a file with its own
   * ID. `capnp` reports a missing ID only then, or for the file it compiles.
   */
  importedWithId(file: string): boolean {
    for (const [importer, imports] of this.graph) {
      if (this.ids.has(importer)) continue;
      if (imports.some((ref) => ref.keyword.startsWith("import") && ref.target === file)) return true;
    }
    return false;
  }

  /**
   * `result` with the relative paths `capnp` printed, when run in the copies'
   * directory, made absolute. A path with a `:` in it becomes a name without
   * one for the same file, so that the first `:<row>:<column>:` of a line
   * ends its path. The longest path that names a mirrored file is the one
   * printed, as a shorter one is a prefix of its name.
   */
  absolutePaths(result: CompileResult): CompileResult {
    const stderr = result.stderr
      .split("\n")
      .map((line) => {
        if (line.startsWith("/")) return line;
        const ends = [...line.matchAll(/:\d+:\d+(?:-\d+)?: /g)].map((m) => m.index);
        if (ends.length === 0) return line;
        const end = [...ends].reverse().find((i) => this.originals.has(resolve(this.tmp, line.slice(0, i)))) ?? ends[0]!;
        let path = resolve(this.tmp, line.slice(0, end));
        const original = this.originals.get(path);
        if (original !== undefined && path.includes(":")) {
          path = resolve(this.tmp, `p${this.originals.size}`);
          this.originals.set(path, original);
        }
        return path + line.slice(end);
      })
      .join("\n");
    return { ...result, stderr };
  }

  /** The file a path printed by `capnp` names, or null. */
  fileOf(printed: string): string | null {
    const path = resolve(printed);
    return this.originals.get(path) ?? (existsSync(path) ? path : null);
  }

  /** Whether `file` was compiled from a copy with an ID in front of line 1. */
  private shifted(file: string, ids: ReadonlyMap<string, string>): number {
    return this.copied.has(file) ? (ids.get(file)?.length ?? -2) + 2 : 0;
  }

  /** A line and column `capnp` printed for `file`, in the original text. */
  position(file: string, row: number, column: number, ids: ReadonlyMap<string, string>): [number, number] {
    return [row, column - (row === 1 ? this.shifted(file, ids) : 0)];
  }

  /** `capnp` output with the paths and columns of the original files. */
  shown(text: string, ids: ReadonlyMap<string, string> = this.ids): string {
    return text
      .split("\n")
      .map((line) => {
        const m = /^(.+?):(\d+):(\d+)(?:-(\d+))?:/.exec(line);
        if (m === null) return line;
        const original = this.originals.get(resolve(m[1]!));
        if (original === undefined) {
          return isAbsolute(m[1]!) ? shownPath(m[1]!) + line.slice(m[1]!.length) : line;
        }
        const shift = m[2] === "1" ? this.shifted(original, ids) : 0;
        const to = m[4] === undefined ? "" : `-${Number(m[4]) - shift}`;
        return `${shownPath(original)}:${m[2]}:${Number(m[3]) - shift}${to}:${line.slice(m[0].length)}`;
      })
      .join("\n");
  }

  /**
   * Drops the statements of `file` that hold the parse errors at `rows`, as
   * the `capnp` parser does. False when the lexer fails on the file, which
   * loses all of it, or when the errors were already dropped once.
   */
  dropStatements(file: string, rows: readonly (readonly [number, number])[]): boolean {
    if (this.dropped.has(file)) return false;
    this.dropped.add(file);
    let source: string;
    try {
      source = this.baseSource(file);
    } catch {
      return false;
    }
    const statements = lexStatements(source);
    if (statements === null) return false;
    const starts = lineStarts(source);
    const drop: Span[] = [];
    for (const [row, column] of rows) {
      const offset = (starts[row - 1] ?? Infinity) + column - 1;
      let innermost: Span | undefined;
      for (const s of statements) {
        if (s.start <= offset && offset < s.end && (innermost === undefined || s.start >= innermost.start)) {
          innermost = s;
        }
      }
      if (innermost === undefined) return false;
      drop.push(innermost);
    }
    this.sources.set(file, blankSpans(source, drop));
    return true;
  }
}

/** An error `capnp` reported in a file, at a line and column of the original text. */
interface TopError {
  readonly file: string;
  readonly row: number;
  readonly column: number;
  readonly line: string;
}

interface CopiedCompile {
  readonly result: CompileResult;
  /** The missing IDs `capnp` reported, as it shows them. */
  readonly missingIds: readonly string[];
  /** The parse errors `capnp` recovered from, as it shows them. */
  readonly parseErrors: readonly string[];
  /** Whether the last compile failed in a file other than the top file. */
  readonly otherErrors: boolean;
}


/**
 * Compile `entry` through `copies`. Each round but the last gives an ID to 1
 * more file, drops the statements with parse errors of 1 more file, or has
 * `onTopErrors` blank more of the top file for its errors at the rows given.
 * With `everyFile`, `onTopErrors` gets the errors of the other files too.
 */
function compileThroughCopies(
  copies: SchemaCopies,
  entry: string,
  compile: (file: string, cwd?: string) => CompileResult,
  maxRounds: number,
  onTopErrors?: (errors: readonly TopError[]) => boolean,
  everyFile = false,
): CopiedCompile | null {
  const missingIds: string[] = [];
  const parseErrors: string[] = [];
  const base = startingDirectory(copies.top);
  let result: CompileResult = { ok: false, stderr: "" };
  let otherErrors = false;
  for (let round = 0; round < maxRounds; round++) {
    const file = copies.write(entry, base);
    if (file === null) return null;
    // In the copies' directory, `capnp` refuses any path that leaves it.
    result = file === entry ? compile(file) : copies.absolutePaths(compile(relative(copies.tmp, file), copies.tmp));
    if (result.ok) break;
    if (result.stderr.includes(ESCAPE_IMPORT_PREFIX)) {
      return {
        result: { ok: false, stderr: 'can\'t use ".." to break out of starting directory' },
        missingIds,
        parseErrors,
        otherErrors: true,
      };
    }
    const ids = new Map(copies.ids);
    const newIds = new Map<string, string>();
    const parsed = new Map<string, [number, number][]>();
    const parseLines: string[] = [];
    const topErrors: TopError[] = [];
    otherErrors = false;
    for (const line of result.stderr.split("\n")) {
      if (line.trim() === "" || WARNING_LINE.test(line)) continue;
      const missing = MISSING_FILE_ID_LINE.exec(line);
      const missingFile = missing === null ? null : copies.fileOf(missing[1]!);
      if (missingFile !== null && !ids.has(missingFile)) {
        if (!newIds.has(missingFile) && copies.importedWithId(missingFile)) {
          missingIds.push(copies.shown(line, ids));
        }
        newIds.set(missingFile, missing![2]!);
        continue;
      }
      const e = ERROR_LINE.exec(line);
      const errorFile = e === null ? null : copies.fileOf(e[1]!);
      if (e === null || errorFile === null) {
        otherErrors = true;
        continue;
      }
      const at = copies.position(errorFile, Number(e[2]), Number(e[3]), ids);
      if (PARSE_ERROR.test(line)) {
        if (parsed.has(errorFile)) parsed.get(errorFile)!.push(at);
        else parsed.set(errorFile, [at]);
        parseLines.push(copies.shown(line, ids));
      } else if (errorFile === copies.top || (everyFile && !copies.sources.has(errorFile))) {
        topErrors.push({ file: errorFile, row: at[0], column: at[1], line });
      } else {
        otherErrors = true;
      }
    }
    for (const [missingFile, id] of newIds) copies.ids.set(missingFile, id);
    let progress = newIds.size > 0;
    if (parsed.size > 0) {
      for (const [parsedFile, rows] of parsed) {
        if (!copies.dropStatements(parsedFile, rows)) {
          return { result: { ok: false, stderr: copies.shown(result.stderr, ids) }, missingIds, parseErrors, otherErrors: true };
        }
      }
      parseErrors.push(...parseLines);
      progress = true;
    }
    if (progress) continue;
    if (otherErrors || topErrors.length === 0 || onTopErrors === undefined || !onTopErrors(topErrors)) {
      return { result: { ok: false, stderr: copies.shown(result.stderr, ids) }, missingIds, parseErrors, otherErrors };
    }
  }
  return {
    result: result.ok ? result : { ok: false, stderr: copies.shown(result.stderr) },
    missingIds,
    parseErrors,
    otherErrors,
  };
}

interface Declaration extends Span {
  readonly name: string | null;
}

/** The name a top-level statement declares, or null. */
function declarationName(text: string): string | null {
  const using = /^using\s+([A-Za-z_][\w\s.]*?)\s*(=|;|$)/.exec(text);
  if (using !== null) {
    return using[2] === "=" ? using[1]!.trim() : (/(\w+)$/.exec(using[1]!.trim())?.[1] ?? null);
  }
  return /^(?:struct|enum|interface|const|annotation)\s+([A-Za-z_]\w*)/.exec(text)?.[1] ?? null;
}

/** The top-level statements of a schema source, with the name each declares. */
function topLevelDeclarations(source: string): Declaration[] {
  const out: Declaration[] = [];
  let depth = 0;
  let start = -1;
  const close = (end: number): void => {
    out.push({ start, end, name: declarationName(source.slice(start, end)) });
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

/** The identifiers of a schema text outside strings and comments. */
function identifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/#[^\n]*|"(?:[^"\\\n]|\\.)*"|[A-Za-z_]\w*/g)) {
    if (m[0][0] !== "#" && m[0][0] !== '"') out.add(m[0]);
  }
  return out;
}

/**
 * The top-level declarations that `keep` does not name, directly or through
 * other declarations it names. Statements without a name, such as file
 * annotations, are used.
 */
function unusedDeclarations(source: string, declarations: readonly Declaration[], keep: string): Declaration[] {
  const byName = new Map<string, Declaration[]>();
  for (const d of declarations) {
    if (d.name !== null) byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
  }
  const used = new Set<Declaration>();
  const queue: Declaration[] = [];
  const use = (d: Declaration): void => {
    if (used.has(d)) return;
    used.add(d);
    queue.push(d);
  };
  for (const d of byName.get(keep) ?? []) use(d);
  for (const d of declarations) if (d.name === null) use(d);
  while (queue.length > 0) {
    const d = queue.pop()!;
    for (const name of identifiers(source.slice(d.start, d.end))) {
      for (const named of byName.get(name) ?? []) use(named);
    }
  }
  return declarations.filter((d) => !used.has(d));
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

/**
 * A handler for `compileThroughCopies` that blanks the top-level declarations
 * of the top file holding the errors, unless one is `keep`, declares no name,
 * or `accept` refuses its error. Their names go to `failed`.
 */
function blankFailedDeclarations(
  copies: SchemaCopies,
  failed: Set<string>,
  keep: string,
  accept: (line: string) => boolean,
): (errors: readonly TopError[]) => boolean {
  return (errors) => {
    const source = copies.baseSource(copies.top);
    const starts = lineStarts(source);
    const declarations = topLevelDeclarations(source);
    let progress = false;
    for (const { file, row, column, line } of errors) {
      if (file !== copies.top) return false;
      const offset = (starts[row - 1] ?? Infinity) + column - 1;
      const d = declarations.find((x) => x.start <= offset && offset < x.end);
      if (d === undefined || d.name === null || d.name === keep || !accept(line)) return false;
      if (!failed.has(d.name)) progress = true;
      failed.add(d.name);
    }
    return progress;
  };
}

interface Edit extends Span {
  readonly text: string;
}

/** Errors after which `capnp` drops the generic arguments and uses the generic type unbranded. */
const GENERIC_ARITY_ERROR =
  /: error: (?:Not enough generic parameters|Too many generic parameters|Declaration does not accept generic parameters|Double-application of generic parameters)\.$/;
const SKIPPED_ORDINAL_ERROR = /: error: Skipped ordinal @\d+\.  Ordinals must be sequential with no holes\.$/;
const SCOPE_DECLARATION = /^\s*(?:struct|enum|interface)\s+([A-Za-z_]\w*)/;
const NAME_RULE_ERROR = /: error: (?:(Type)|Non-type) names must begin with a (?:capital|lower-case) letter\.$/;
const INVALID_ID_ERROR = /: error: Invalid ID\.  /;
const DEFINED_TWICE_ERROR = /: error: '[^']*' is already defined in this scope\.$/;
const DUPLICATE_ID_ERROR = /: error: Duplicate ID @0x[0-9a-f]+\.$/;
const FIRST_DEFINED_ERROR = /: error: (?:'[^']*' previously defined here|ID @0x[0-9a-f]+ originally used here)\.$/;
const IMPORT_FAILED_ERROR = /: error: Import failed: /;
const NAME_TOKEN = /#[^\n]*|"(?:[^"\\\n]|\\.)*"|[A-Za-z_]\w*/g;

/**
 * A name of the same length as `name` that keeps the naming rule `capnp`
 * checks (a capital first letter for types) and is no identifier of `taken`.
 * Null when there is none.
 */
function ruleName(name: string, type: boolean, taken: ReadonlySet<string>): string | null {
  const first = type ? name[0]!.toUpperCase() : name[0]!.toLowerCase();
  const letters = [...name.slice(1)].map((c, i) => [c, i]).filter(([c]) => /[A-Za-z]/.test(c as string));
  for (let mask = 0; mask < Math.min(1 << letters.length, 256); mask++) {
    const rest = [...name.slice(1)];
    letters.forEach(([c, i], bit) => {
      if (mask & (1 << bit)) {
        const ch = c as string;
        rest[i as number] = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
      }
    });
    const candidate = first + rest.join("");
    if (candidate !== name && !taken.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Edits that give the declaration named at `start` in `source` the name
 * `to`, with the references `capnp` resolves to it: for a type, the names
 * after `:` or `.`, in generic arguments, in an alias and before `.`; for
 * another declaration, the names after `$`, `.` or `=` and the field names
 * of struct values; for an alias, every name but member names.
 */
function renameEdits(source: string, start: number, name: string, to: string, type: boolean, alias: boolean): Edit[] {
  const out: Edit[] = [];
  NAME_TOKEN.lastIndex = 0;
  for (let m = NAME_TOKEN.exec(source); m !== null; m = NAME_TOKEN.exec(source)) {
    if (m[0] !== name) continue;
    const before = source.slice(0, m.index).trimEnd();
    const prev = before[before.length - 1] ?? "";
    const next = source.slice(m.index + name.length).trimStart()[0] ?? "";
    const valueField = (prev === "(" || prev === ",") && next === "=";
    const reference = alias
      ? next !== "@" && !valueField
      : type
      ? prev === ":" ||
        prev === "." ||
        ((prev === "(" || prev === ",") && next !== "=") ||
        (prev === "=" && (next === "." || /\busing\s+[A-Za-z_]\w*\s*=$/.test(before)))
      : prev === "$" || prev === "." || prev === "=" || valueField;
    if (m.index === start || reference) out.push({ start: m.index, end: m.index + name.length, text: to });
  }
  return out;
}

/** The `(...)` group that ends at `end` in `source`, or null. */
function groupBefore(source: string, start: number, end: number): Span | null {
  if (source[end - 1] !== ")") return null;
  let depth = 0;
  for (let i = end - 1; i >= start; i--) {
    if (source[i] === ")") depth++;
    else if (source[i] === "(" && --depth === 0) return { start: i, end };
  }
  return null;
}

/**
 * Edits that give the ordinals of the struct, enum or interface `scope` the
 * numbers 0 to n - 1 in their order, with the same length, as `capnp` lays
 * out members by the order of their ordinals after it reports a hole.
 * Members of nested declarations keep theirs. Empty when 2 members share an ordinal.
 */
function renumberOrdinals(source: string, statements: readonly Span[], scope: Span): Edit[] {
  const nested = statements.filter(
    (st) => st.start > scope.start && st.end <= scope.end && SCOPE_DECLARATION.test(source.slice(st.start, st.end)),
  );
  const bodyStart = source.indexOf("{", scope.start);
  if (bodyStart < 0) return [];
  const ordinals: { start: number; end: number; value: number }[] = [];
  const pattern = /#[^\n]*|"(?:[^"\\\n]|\\.)*"|\b[A-Za-z_]\w*\s*@(\d+)\b/g;
  pattern.lastIndex = bodyStart;
  for (let m = pattern.exec(source); m !== null && m.index < scope.end; m = pattern.exec(source)) {
    if (m[1] === undefined || nested.some((st) => st.start <= m!.index && m!.index < st.end)) continue;
    const end = m.index + m[0].length;
    ordinals.push({ start: end - m[1].length, end, value: Number(m[1]) });
  }
  const values = [...new Set(ordinals.map((o) => o.value))].sort((a, b) => a - b);
  if (values.length !== ordinals.length) return [];
  return ordinals
    .filter((o) => values.indexOf(o.value) !== o.value)
    .map((o) => ({ start: o.start, end: o.end, text: String(values.indexOf(o.value)).padEnd(o.end - o.start) }));
}

/**
 * The types a `capnp` command loads, which compiles them: `input` loads
 * only the root type and the types of default values it holds, as `encode`
 * does for text that sets no field of another type; `fields` loads the type
 * of each field of the root too, as text output does; `graph` loads every
 * type the root reaches, as JSON does.
 */
type Reach = "input" | "fields" | "graph";

/**
 * The nodes `capnp` compiles to load `root` for `reach`, in the order it
 * loads them, the nodes it needs the IDs of for them, and all nodes `root`
 * reaches.
 */
function compiledNodes(
  root: StructSchema,
  reach: Reach,
): { compiled: Set<bigint>; needed: Set<bigint>; all: Set<bigint> } {
  const typesOf = (struct: StructSchema, withDefault: boolean): Schema[] => {
    const out: Schema[] = [];
    for (const field of struct.getFields()) {
      let type = field.getType();
      if (field.isGroup()) {
        out.push(type.asStruct(), ...typesOf(type.asStruct(), withDefault));
        continue;
      }
      if (withDefault && !field.hadExplicitDefault) continue;
      while (type.isList()) type = type.asList().getElementType();
      if (type.isStruct()) out.push(type.asStruct());
      else if (type.isEnum()) out.push(type.asEnum());
      else if (type.isInterface()) out.push(type.asInterface());
    }
    return out;
  };
  const closure = (start: readonly Schema[], withDefault: boolean): Set<bigint> => {
    const seen = new Set<bigint>();
    const pending = [...start];
    while (pending.length > 0) {
      const node = pending.shift()!;
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      if (node instanceof StructSchema) pending.push(...typesOf(node, withDefault));
    }
    return seen;
  };
  const all = closure([root], false);
  const start = reach === "fields" ? [root, ...typesOf(root, false)] : [root];
  const compiled = reach === "graph" ? all : closure(start, true);
  const needed = new Set(compiled);
  for (const id of compiled) {
    const node = root.loader.get(id);
    if (node instanceof StructSchema) for (const type of typesOf(node, false)) needed.add(type.id);
  }
  return { compiled, needed, all };
}

/** The ID of a schema file of `copies`, as it declares it or as `capnp` suggested it. */
function schemaFileId(copies: SchemaCopies, file: string): bigint | null {
  const given = copies.ids.get(file);
  if (given !== undefined) return BigInt(given.slice(1));
  try {
    const m = /^(?:\s|#[^\n]*\n)*@(0x[0-9a-fA-F]+)\s*;/.exec(copies.baseSource(file));
    return m === null ? null : BigInt(m[1]!);
  } catch {
    return null;
  }
}

/** An error as `capnp` shows it, with its file and the names of the declarations that hold it. */
interface ShownError {
  readonly line: string;
  readonly file: string;
  readonly scope: readonly string[];
}

/**
 * Edits that let `capnp compile` take declarations with errors that `capnp encode`, `decode` and `convert` report and then pass
 * over: a field type that does not resolve becomes Void, a default value
 * that does not fit its type is dropped, generic arguments of the wrong
 * number are dropped, and ordinals with a hole are numbered again.
 * Declarations `capnp` keeps after an error keep their place: a name that
 * breaks the naming rule gets one that keeps it, recorded in `renames`, an
 * invalid or duplicate ID is dropped, and so is a second definition of a
 * name. An alias whose import fails is dropped. Records the edits of each
 * file in `edits` and the errors in `shown`; returns the other errors.
 */
function editFailedFields(
  copies: SchemaCopies,
  edits: Map<string, Map<string, Edit>>,
  shown: ShownError[],
  renames: Map<string, string>,
): (errors: readonly TopError[]) => { rest: TopError[]; progress: boolean } {
  return (errors) => {
    const rest: TopError[] = [];
    let progress = false;
    const byFile = new Map<string, TopError[]>();
    for (const error of errors) byFile.set(error.file, [...(byFile.get(error.file) ?? []), error]);
    for (const [file, fileErrors] of byFile) {
      let source: string;
      try {
        source = copies.baseSource(file);
      } catch {
        rest.push(...fileErrors);
        continue;
      }
      const statements = lexStatements(source) ?? [];
      const starts = lineStarts(source);
      const fileEdits = edits.get(file) ?? new Map<string, Edit>();
      edits.set(file, fileEdits);
      for (const error of fileErrors) {
        const offset = (starts[error.row - 1] ?? Infinity) + error.column - 1;
        let innermost: Span | undefined;
        let scope: Span | undefined;
        const scopes: string[] = [];
        for (const st of statements) {
          if (st.start > offset || offset >= st.end) continue;
          if (innermost === undefined || st.start >= innermost.start) innermost = st;
          const named = SCOPE_DECLARATION.exec(source.slice(st.start, st.end));
          if (named !== null) {
            scopes.push(named[1]!);
            if (scope === undefined || st.start >= scope.start) scope = st;
          }
        }
        // A name already given another name breaks a rule only in the copy, as an alias of a renamed type does.
        const again = NAME_RULE_ERROR.test(error.line) && [...fileEdits.values()].some((edit) => edit.start === offset);
        const more = errorEdits(source, statements, offset, innermost, scope, error.line, fileEdits, renames);
        if (more === null) {
          rest.push(error);
          continue;
        }
        for (const edit of more) {
          // A name renamed again for another naming rule replaces its first edit.
          for (const [key, old] of fileEdits) if (old.start === edit.start && old.end === edit.end) fileEdits.delete(key);
          fileEdits.set(`${edit.start}:${edit.text}`, edit);
        }
        // `capnp` compiles an alias where a name resolves through it, not with the declaration that holds it.
        const alias = innermost !== undefined && /^\s*using\b/.test(source.slice(innermost.start, innermost.end));
        if (!again) shown.push({ line: copies.shown(error.line), file, scope: alias ? [] : scopes });
        if (more.length > 0) progress = true;
      }
    }
    return { rest, progress };
  };
}

/** The new edits of `editFailedFields` for 1 error at `offset` of `source`, or null when there are none. */
function errorEdits(
  source: string,
  statements: readonly Span[],
  offset: number,
  innermost: Span | undefined,
  scope: Span | undefined,
  line: string,
  edits: ReadonlyMap<string, Edit>,
  renames: Map<string, string>,
): Edit[] | null {
  const fresh = (edit: Edit): boolean => !edits.has(`${edit.start}:${edit.text}`);
  const blank = (span: Span): Edit => ({ ...span, text: blankSpans(source.slice(span.start, span.end), [{ start: 0, end: span.end - span.start }]) });
  const e = ERROR_LINE.exec(line)!;
  const end = offset + (e[4] === undefined ? 0 : Number(e[4]) - Number(e[3]));
  if (GENERIC_ARITY_ERROR.test(line)) {
    const group = groupBefore(source, offset, Math.max(end, offset + 1));
    if (group !== null && fresh({ ...group, text: " ".repeat(group.end - group.start) })) {
      return [{ ...group, text: " ".repeat(group.end - group.start) }];
    }
  }
  if (SKIPPED_ORDINAL_ERROR.test(line) && scope !== undefined) {
    const renumbered = renumberOrdinals(source, statements, scope);
    if (renumbered.length > 0) return renumbered.filter(fresh);
  }
  const rule = NAME_RULE_ERROR.exec(line);
  if (rule !== null && /^[A-Za-z]\w*$/.test(source.slice(offset, end))) {
    const name = source.slice(offset, end);
    const to = ruleName(name, rule[1] !== undefined, new Set([...identifiers(source), ...renames.keys()]));
    if (to !== null) {
      renames.set(to, name);
      const alias = innermost !== undefined && /^\s*using\b/.test(source.slice(innermost.start, innermost.end));
      return renameEdits(source, offset, name, to, rule[1] !== undefined, alias);
    }
  }
  if (INVALID_ID_ERROR.test(line) && /^0x[0-9a-fA-F]+$/.test(source.slice(offset, end))) {
    const start = source[offset - 1] === "@" ? offset - 1 : offset;
    return [{ start, end, text: " ".repeat(end - start) }];
  }
  if (DEFINED_TWICE_ERROR.test(line) && innermost !== undefined) return [blank(innermost)];
  if (DUPLICATE_ID_ERROR.test(line) && innermost !== undefined) {
    const header = /^[^{;]*/.exec(source.slice(innermost.start, innermost.end))![0];
    const id = /@0x[0-9a-fA-F]+/.exec(header);
    return id === null ? [] : [blank({ start: innermost.start + id.index, end: innermost.start + id.index + id[0].length })];
  }
  if (FIRST_DEFINED_ERROR.test(line)) return [];
  if (IMPORT_FAILED_ERROR.test(line) && innermost !== undefined && /^\s*using\b/.test(source.slice(innermost.start, innermost.end))) {
    return [blank(innermost)];
  }
  const field =
    innermost === undefined ? null : /^\s*[A-Za-z_]\w*\s*@\d+\s*:/.exec(source.slice(innermost.start, innermost.end));
  if (innermost === undefined || field === null) return null;
  const typeStart = innermost.start + field[0].length;
  let depth = 0;
  let typeEnd = typeStart;
  for (; typeEnd < innermost.end; typeEnd++) {
    const ch = source[typeEnd]!;
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (depth === 0 && (ch === "=" || ch === "$" || ch === ";")) break;
  }
  // The end of the default value after `=`, or null when no `$` or `;` ends it in the statement.
  const fieldDefaultEnd = (): number | null => {
    let valueEnd = typeEnd + 1;
    for (let d = 0; valueEnd < innermost.end; valueEnd++) {
      const ch = source[valueEnd]!;
      if (ch === '"') {
        for (valueEnd++; valueEnd < innermost.end && source[valueEnd] !== '"'; valueEnd++) {
          if (source[valueEnd] === "\\") valueEnd++;
        }
      } else if (ch === "#" || ch === "`") {
        while (valueEnd + 1 < innermost.end && source[valueEnd + 1] !== "\n" && source[valueEnd + 1] !== "\r") valueEnd++;
      } else if (ch === "(" || ch === "[") d++;
      else if (ch === ")" || ch === "]") d--;
      else if (d === 0 && (ch === "$" || ch === ";")) return valueEnd;
    }
    return null;
  };
  let edit: Edit | null = null;
  if (offset >= typeStart && offset < typeEnd) {
    // `capnp` uses a generic type without its arguments when one fails.
    const open = source.indexOf("(", typeStart);
    const args = open < 0 || open >= typeEnd ? null : groupBefore(source, open, groupEnd(source, open));
    const callee = open < 0 ? "" : source.slice(typeStart, open).trim();
    if (args !== null && offset > args.start && offset < args.end && callee !== "List") {
      edit = { ...args, text: " ".repeat(args.end - args.start) };
    } else {
      const endSpan = (source[typeEnd] === "=" ? fieldDefaultEnd() : null) ?? typeEnd;
      const tail = endSpan - typeStart >= 6 ? source.slice(typeStart + 6, endSpan).replace(/[^\n]/g, " ") : "";
      edit = { start: typeStart, end: endSpan, text: ` Void ${tail}` };
    }
    if (!fresh(edit)) return [];
  } else if (source[typeEnd] === "=" && offset > typeEnd) {
    const valueEnd = fieldDefaultEnd() ?? innermost.end;
    if (offset < valueEnd) edit = { start: typeEnd, end: valueEnd, text: " ".repeat(valueEnd - typeEnd) };
  }
  return edit === null || !fresh(edit) ? null : [edit];
}

/**
 * `cgr` with each name that is a key of `renames` given back the name it
 * maps to, of the same length, where no letter, digit or `_` is next to it.
 * A text starts at a word boundary, so the byte before it may be any byte.
 */
function restoreNames(cgr: Uint8Array, renames: ReadonlyMap<string, string>): Uint8Array {
  const word = (byte: number | undefined): boolean =>
    byte !== undefined && (byte === 0x5f || (byte >= 0x30 && byte <= 0x39) || ((byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a));
  for (const [to, name] of renames) {
    const from = new TextEncoder().encode(to);
    const back = new TextEncoder().encode(name);
    for (let i = cgr.indexOf(from[0]!); i >= 0 && i + from.length <= cgr.length; i = cgr.indexOf(from[0]!, i + 1)) {
      if ((word(cgr[i - 1]) && i % 8 !== 0) || word(cgr[i + from.length])) continue;
      if (from.some((b, k) => cgr[i + k] !== b)) continue;
      cgr.set(back, i);
    }
  }
  return cgr;
}

/** `source` with `edits`, which do not overlap. */
function applyEdits(source: string, edits: Iterable<Edit>): string {
  let out = source;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

/**
 * Drops the statements of the top file that hold the parse errors `capnp`
 * reported for it, and returns those errors as `capnp` shows them. Null when
 * the lexer fails on the file, so that `capnp` loses all of it.
 */
function dropTopParseErrors(copies: SchemaCopies, stderr: string): string[] | null {
  const rows: [number, number][] = [];
  const lines: string[] = [];
  for (const line of stderr.split("\n")) {
    const e = ERROR_LINE.exec(line);
    if (e === null || !PARSE_ERROR.test(line) || resolve(e[1]!) !== copies.top) continue;
    rows.push([Number(e[2]), Number(e[3])]);
    lines.push(copies.shown(line));
  }
  if (rows.length === 0) return [];
  return copies.dropStatements(copies.top, rows) ? lines : null;
}

/**
 * Compile for `capnp eval`, which neither requires file IDs, nor stops at a
 * parse error it recovers from, nor reports errors in declarations the
 * evaluated name does not use. `capnp compile` does all 3, so this compiles
 * copies (see `SchemaCopies`) of the evaluated file without the top-level
 * declarations the evaluated name does not mention. Errors in the declarations
 * it keeps blank them too, unless the evaluated declaration holds one. When
 * that fails in another file, a declaration may be used only through it, so
 * the copies keep every declaration that compiles instead.
 */
function compileForEval(
  stderr: string,
  schemaPath: string,
  target: string,
  includes: readonly string[],
  compile: (file: string, cwd?: string) => CompileResult,
): CopiedCompile | null {
  const top = resolve(schemaPath);
  const keep = target.split(/[.([]/)[0]!.trim();
  const tmp = mkdtempSync(joinPath(tmpdir(), "capnp-ts-eval-"));
  try {
    const attempt = (dir: string, lean: boolean): CopiedCompile | null => {
      mkdirSync(dir);
      const copies = new SchemaCopies(dir, includes, top);
      const parseErrors = dropTopParseErrors(copies, stderr);
      if (parseErrors === null) return null;
      for (const line of stderr.split("\n")) {
        const m = MISSING_FILE_ID_LINE.exec(line);
        if (m !== null && resolve(m[1]!) === top) copies.ids.set(top, m[2]!);
      }
      const failed = new Set<string>();
      copies.topText = (source) => {
        const declarations = topLevelDeclarations(source);
        const unused = lean ? unusedDeclarations(source, declarations, keep) : [];
        return blankSpans(source, [
          ...unused,
          ...declarations.filter((d) => d.name !== null && failed.has(d.name)),
        ]);
      };
      const declarationCount = topLevelDeclarations(copies.baseSource(top)).length;
      const result = compileThroughCopies(
        copies,
        top,
        compile,
        importClosureSize(top, includes) + declarationCount + 2,
        blankFailedDeclarations(copies, failed, keep, () => true),
      );
      return result === null ? null : { ...result, parseErrors: [...parseErrors, ...result.parseErrors] };
    };
    const lean = attempt(joinPath(tmp, "lean"), true);
    if (lean === null || lean.result.ok || !lean.otherErrors) return lean;
    const full = attempt(joinPath(tmp, "full"), false);
    return full !== null && full.result.ok ? full : lean;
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
 * How `capnp` compiles for one command: only what `name` needs. Errors
 * `capnp` reports whatever it compiles go to `onErrors`, and the command
 * still runs and exits with status 1. `capnp encode`, `decode` and `convert`
 * also report each file without an ID that the root type reaches that way,
 * when `reportMissingIds` is set.
 */
interface LazyCompile {
  readonly name: string;
  readonly reportMissingIds: boolean;
  /** Whether the command compiles annotations, as conversions to or from JSON do. */
  readonly annotations: boolean;
  /** The types the command loads besides the root type (see `compiledNodes`). */
  readonly reach: Reach;
  readonly onErrors: (lines: string) => void;
  readonly onWarnings: (lines: string) => void;
}

interface SchemaCompile {
  readonly result: CompileResult;
  /** The lines of the first compile about a file it met twice, at two paths or under two IDs. */
  readonly twice: readonly string[];
  /** The import path the first compile used. */
  readonly importPath: readonly string[];
  readonly includes: readonly string[];
  readonly compile: (file: string, cwd?: string) => CompileResult;
}

/**
 * `capnp compile` of `schemaPath`. A schema tree that ships its own copy of
 * a standard file (such as capnp/c++.capnp) is compiled again with the tree
 * first in the import path, so that both imports name the same file.
 */
function compileSchema(schemaPath: string, opts: SchemaLoadOptions | undefined): SchemaCompile {
  let includes: string[] = [...(opts?.importPaths ?? [])];
  if (!opts?.noStandardImport) {
    const envInc = findCapnpStandardInclude();
    if (envInc) includes.push(envInc);
  }
  const compile = (file: string, cwd?: string): CompileResult => {
    const args: string[] = ["compile", "-o-"];
    if (opts?.noStandardImport) args.push("--no-standard-import");
    for (const dir of includes) args.push(`-I${cwd === undefined ? dir : resolve(dir)}`);
    args.push(file);
    return runCapnpCompile(args, cwd);
  };

  let result = compile(schemaPath);
  const twice = result.stderr
    .split("\n")
    .filter((line) => DUPLICATE_ID_LINE.test(line) || ORIGINAL_ID_LINE.test(line) || SAME_FILE_WARNING.test(line));
  const importPath = includes;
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
  return { result, twice, importPath, includes, compile };
}

function isCgrPath(schemaPath: string, opts: SchemaLoadOptions | undefined): boolean {
  return (opts?.cgr ?? false) || schemaPath.endsWith(".cgr.bin") || schemaPath.endsWith(".cgr");
}

function loadSchema(
  schemaPath: string,
  opts: SchemaLoadOptions | undefined,
  lazy?: LazyCompile,
): { loader: SchemaLoader; fileId: bigint | undefined } {
  if (isCgrPath(schemaPath, opts)) {
    const bytes = new Uint8Array(readFileSync(schemaPath));
    const loader = SchemaLoader.fromCgr(bytes);
    return { loader, fileId: loader.requestedFiles()[0]?.id };
  }

  const { result: first, includes, compile } = compileSchema(schemaPath, opts);
  let result = first;
  if (!result.ok && lazy !== undefined) {
    const retry = compileForEval(result.stderr, schemaPath, lazy.name, includes, compile);
    if (retry !== null) {
      const eager = eagerErrorLines(result.stderr, schemaPath);
      const reported = [
        ...retry.parseErrors,
        ...result.stderr.split("\n").filter((line) => eager.has(line)),
        ...(lazy.reportMissingIds ? retry.missingIds : []),
      ];
      if (reported.length > 0) lazy.onErrors(reported.join("\n"));
      result = retry.result;
    }
  }
  if (!result.ok) {
    throw new CapnpError("ARG", result.stderr);
  }

  const loader = SchemaLoader.fromCgr(new Uint8Array(result.stdout));
  return { loader, fileId: loader.requestedFiles()[0]?.id };
}

// ---------------------------------------------------------------------------
// Root type names
// ---------------------------------------------------------------------------

const BUILTIN_TYPE_NAMES = new Set([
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
  "List",
  "AnyPointer",
  "AnyStruct",
  "AnyList",
  "Capability",
]);

const ROOT_NAME_TOKEN = /(\s+)|(import\s*"[^"\\\n]*")|([A-Za-z_]\w*)|([.(),])/y;
const ROOT_TOP = "CapnpTop";
const ROOT_FIELD_PREFIX = "struct CapnpWrap { root @0 :";

interface RootWrapper {
  readonly source: string;
  /** For each character of the name in line 3 of `source`, its offset in the type name. */
  readonly offsets: readonly number[];
}

/**
 * A schema that names the type `typeName` names in the file scope of `top`,
 * so that `capnp compile` resolves it as `capnp` resolves a root type name:
 * through aliases and imports, checking generic arguments, and compiling only
 * what the type needs. Null when the name holds something other than names,
 * generic arguments and imports.
 */
function rootWrapper(typeName: string, top: string, topNames: ReadonlySet<string>): RootWrapper | null {
  let expr = "";
  const offsets: number[] = [];
  let prev = "";
  for (let i = 0; i < typeName.length; ) {
    ROOT_NAME_TOKEN.lastIndex = i;
    const m = ROOT_NAME_TOKEN.exec(typeName);
    if (m === null) return null;
    const token = m[0];
    const startsName = prev === "" || prev === "(" || prev === ",";
    let out = m[2] !== undefined ? Buffer.from(token, "utf8").toString("latin1") : token;
    if (startsName && m[3] !== undefined && (!BUILTIN_TYPE_NAMES.has(token) || topNames.has(token))) {
      out = `${ROOT_TOP}.${token}`;
    } else if (startsName && token === ".") {
      out = `${ROOT_TOP}.`;
    }
    for (let k = 0; k < out.length; k++) offsets.push(i + Math.max(0, k - (out.length - token.length)));
    expr += out;
    if (m[1] === undefined) prev = m[2] === undefined ? token : "import";
    i += token.length;
  }
  if (expr.trim() === "") return null;
  offsets.push(typeName.length);
  const id = (BigInt(`0x${randomBytes(8).toString("hex")}`) | (1n << 63n)).toString(16);
  return {
    source:
      `@0x${id};\nusing ${ROOT_TOP} = import "${encodeCapnpImportPath(basename(top))}";\n${ROOT_FIELD_PREFIX}${expr}; }\n`,
    offsets,
  };
}

/** `source` with each ID moved to another, as `capnp` does for the second of two nodes with one ID. */
function movedIds(source: string): string {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|#[^\n]*|@0x([0-9a-fA-F]{1,16})\b/g, (match, hex: string | undefined) => {
    if (hex === undefined) return match;
    const id = (BigInt(`0x${hex}`) ^ 0x2b6f3c1d9e4a7f05n) | (1n << 63n);
    return `@0x${id.toString(16)}`;
  });
}

/** The files that `capnp` output reports under one ID at two of their split copies. */
function sameFileTwice(copies: SchemaCopies, stderr: string): Set<string> {
  const first = new Map<string, string>();
  const second = new Map<string, string>();
  for (const line of stderr.split("\n")) {
    const dup = DUPLICATE_ID_LINE.exec(line);
    const orig = ORIGINAL_ID_LINE.exec(line);
    const m = dup ?? orig;
    const file = m === null ? null : copies.fileOf(m[1]!);
    if (file !== null) (dup !== null ? second : first).set(m![2]!, file);
  }
  const files = new Set<string>();
  for (const [id, file] of second) if (first.get(id) === file) files.add(file);
  return files;
}

/**
 * Reports what `capnp` reports when the root type reaches two copies of one
 * file: the duplicate IDs when it reaches both, through types or, for JSON,
 * annotations; and for JSON the warning about one file at two paths.
 * Returns the root type as `capnp` loads it then, where the nodes of the
 * second copy have other IDs, or null when it reaches only one copy.
 */
function reportTwice(
  top: string,
  typeName: string,
  compiled: SchemaCompile,
  lazy: LazyCompile,
): StructSchema | null {
  let topSource: string;
  try {
    topSource = readFileSync(top, "latin1");
  } catch {
    return null;
  }
  const topNames = new Set(topLevelDeclarations(topSource).map((d) => d.name ?? ""));
  const wrapper = rootWrapper(typeName, top, topNames);
  if (wrapper === null) return null;
  const tmp = mkdtempSync(joinPath(tmpdir(), "capnp-ts-root-"));
  try {
    const entry = joinPath(dirname(top), `capnp-ts-root-${randomBytes(4).toString("hex")}.capnp`);
    const closure = importClosureSize(top, compiled.importPath);
    const copiesIn = (dir: string): SchemaCopies => {
      mkdirSync(dir);
      const copies = new SchemaCopies(dir, compiled.importPath, top);
      copies.sources.set(entry, wrapper.source);
      copies.allText = lazy.annotations ? (source) => source : blankAnnotations;
      return copies;
    };
    const warnings = compiled.twice.filter((line) => SAME_FILE_WARNING.test(line));
    if (warnings.length > 0) {
      const split = copiesIn(joinPath(tmp, "paths"));
      split.splitBases = true;
      const checked = compileThroughCopies(split, entry, compiled.compile, closure + 2);
      const twice = checked === null || checked.result.ok ? new Set<string>() : sameFileTwice(split, checked.result.stderr);
      const reached = warnings.filter((line) =>
        [...line.matchAll(/\bpath = ([^;]+)/g)].some((m) =>
          [process.cwd(), ...compiled.importPath].some((dir) => twice.has(resolve(dir, m[1]!.trim()))),
        ),
      );
      if (reached.length > 0) lazy.onWarnings(reached.join("\n"));
    }
    if (!compiled.twice.some((line) => DUPLICATE_ID_LINE.test(line))) return null;
    const copies = copiesIn(joinPath(tmp, "ids"));
    const reported: string[] = [];
    for (let round = 0; round <= closure; round++) {
      const checked = compileThroughCopies(copies, entry, compiled.compile, closure + 2);
      if (checked === null) return null;
      if (checked.result.ok) {
        if (reported.length === 0) return null;
        lazy.onErrors(reported.join("\n"));
        const loader = SchemaLoader.fromCgr(new Uint8Array(checked.result.stdout));
        const fileId = loader.requestedFiles()[0]?.id;
        const wrapId = fileId === undefined ? null : loader.lookupChild(fileId, "CapnpWrap");
        const type = wrapId === null ? undefined : loader.get(wrapId).asStruct().findFieldByName("root")?.getType();
        return type !== undefined && type.isStruct() ? type.asStruct() : null;
      }
      const lines = checked.result.stderr.split("\n");
      const seconds = new Set<string>();
      for (const line of lines) {
        const dup = DUPLICATE_ID_LINE.exec(line);
        const file = dup === null ? null : copies.fileOf(dup[1]!);
        if (file !== null && !copies.sources.has(file)) seconds.add(file);
      }
      if (seconds.size === 0) return null;
      reported.push(...lines.filter((line) => DUPLICATE_ID_LINE.test(line) || ORIGINAL_ID_LINE.test(line)));
      for (const file of seconds) copies.sources.set(file, movedIds(copies.baseSource(file)));
    }
    return null;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The struct `typeName` names in `schemaPath`, loaded as `capnp encode`,
 * `decode` and `convert` load it. A name that is not a plain path to a struct
 * of the compiled file, or a file that `capnp compile` rejects, is compiled
 * through a schema that names only the root type (see `rootWrapper`).
 */
function loadRootSchema(
  schemaPath: string,
  typeName: string,
  opts: SchemaLoadOptions | undefined,
  lazy: LazyCompile,
  program: string,
): StructSchema {
  if (isCgrPath(schemaPath, opts)) {
    const { loader, fileId } = loadSchema(schemaPath, opts);
    return loader.resolveStruct(typeName, fileId);
  }
  const compiled = compileSchema(schemaPath, opts);
  const schema = rootSchemaOf(schemaPath, typeName, compiled, lazy, program);
  if (compiled.twice.length === 0) return schema;
  return reportTwice(resolve(schemaPath), typeName, compiled, lazy) ?? schema;
}

function rootSchemaOf(
  schemaPath: string,
  typeName: string,
  compiled: SchemaCompile,
  lazy: LazyCompile,
  program: string,
): StructSchema {
  const { result, includes, compile } = compiled;
  let fallback: StructSchema | undefined;
  if (result.ok) {
    const loader = SchemaLoader.fromCgr(new Uint8Array(result.stdout));
    const fileId = loader.requestedFiles()[0]?.id;
    if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(typeName)) {
      let id: bigint | null = fileId ?? null;
      for (const part of typeName.split(".")) id = id === null ? null : loader.lookupChild(id, part);
      if (id !== null && loader.get(id).which === "struct") return loader.get(id).asStruct();
    }
    try {
      fallback = loader.resolveStruct(typeName, fileId);
    } catch {
      fallback = undefined;
    }
  }

  const top = resolve(schemaPath);
  let topSource: string;
  try {
    topSource = readFileSync(top, "latin1");
  } catch {
    topSource = "";
  }
  const topNames = new Set(topLevelDeclarations(topSource).map((d) => d.name ?? ""));
  const wrapper = rootWrapper(typeName, top, topNames);
  const unresolved = (): StructSchema => {
    if (fallback !== undefined) return fallback;
    throw new CapnpError("ARG", result.ok ? `'${typeName}' is not defined` : result.stderr);
  };
  if (wrapper === null) {
    if (result.ok && fallback === undefined) {
      throw new CliUsageError(program, `${typeName}: Couldn't parse type name.`);
    }
    return unresolved();
  }

  const tmp = mkdtempSync(joinPath(tmpdir(), "capnp-ts-root-"));
  try {
    const entry = joinPath(dirname(top), `capnp-ts-root-${randomBytes(4).toString("hex")}.capnp`);
    const copies = new SchemaCopies(tmp, includes, top);
    copies.sources.set(entry, wrapper.source);
    const parseErrors = result.ok ? [] : dropTopParseErrors(copies, result.stderr);
    if (parseErrors === null) return unresolved();
    const failed = new Set<string>();
    const blankFailed = blankFailedDeclarations(
      copies,
      failed,
      "",
      (line) => EAGER_ERROR.test(line) || FILE_SCOPE_ERROR.test(line),
    );
    const edits = new Map<string, Map<string, Edit>>();
    const fieldErrors: ShownError[] = [];
    const renames = new Map<string, string>();
    const editFields = editFailedFields(copies, edits, fieldErrors, renames);
    const compiled = compileThroughCopies(
      copies,
      entry,
      compile,
      importClosureSize(top, includes) + topNames.size + 2,
      (errors) => {
        copies.topText = (source) => {
          const edited = applyEdits(source, edits.get(top)?.values() ?? []);
          return blankSpans(
            edited,
            topLevelDeclarations(edited).filter((d) => d.name !== null && failed.has(d.name)),
          );
        };
        const { rest, progress } = editFields(errors);
        for (const [file, fileEdits] of edits) {
          if (file !== top) copies.fileText.set(file, (source) => applyEdits(source, fileEdits.values()));
        }
        const blanked = rest.length > 0 && blankFailed(rest);
        return progress || blanked;
      },
      true,
    );
    if (compiled === null) return unresolved();
    const lazyResult = { ...compiled, parseErrors: [...parseErrors, ...compiled.parseErrors] };
    const eager = result.ok ? new Set<string>() : eagerErrorLines(result.stderr, schemaPath);
    // `capnp` reports a missing ID when it parses the file, and only when
    // no error came before, so not after a parse error of the top file.
    const fileOfLine = (line: string): string => resolve(/^(.+?):\d+:/.exec(line)?.[1] ?? "");
    const missingIds = !lazy.reportMissingIds || lazyResult.parseErrors.some((line) => fileOfLine(line) === top)
      ? []
      : lazyResult.missingIds;
    const reportedWith = (shownErrors: readonly string[], shownIds: readonly string[]): string[] => [
      ...lazyResult.parseErrors,
      ...shownIds.filter((line) => fileOfLine(line) === top),
      ...(result.ok ? [] : result.stderr.split("\n").filter((line) => eager.has(line))),
      ...shownErrors.filter((line) => !eager.has(line)),
      ...shownIds.filter((line) => fileOfLine(line) !== top),
    ];
    const reported = reportedWith(fieldErrors.map((error) => error.line), missingIds);
    if (lazyResult.result.ok) {
      const loader = SchemaLoader.fromCgr(restoreNames(new Uint8Array(lazyResult.result.stdout), renames));
      const fileId = loader.requestedFiles()[0]?.id;
      const wrapId = fileId === undefined ? null : loader.lookupChild(fileId, "CapnpWrap");
      const field = wrapId === null ? null : loader.get(wrapId).asStruct().findFieldByName("root");
      const type = field?.getType();
      if (type === undefined || !type.isStruct()) {
        if (reported.length > 0) lazy.onErrors(reported.join("\n"));
        throw new CliUsageError(program, `${typeName}: Type is not a struct.`);
      }
      const nodes = compiledNodes(type.asStruct(), lazy.reach);
      const fileIds = new Map<string, bigint | null>();
      const fileIdOf = (file: string): bigint | null => {
        if (!fileIds.has(file)) fileIds.set(file, schemaFileId(copies, file));
        return fileIds.get(file)!;
      };
      const order = [...nodes.compiled];
      // An error outside any struct, enum or interface, or in one the schema does not hold, comes first.
      const loadOrder = (error: ShownError): number | null => {
        let id = fileIdOf(error.file);
        for (const name of error.scope) id = id === null ? null : loader.lookupChild(id, name);
        if (id === null || error.scope.length === 0) return -1;
        const at = order.indexOf(id);
        return at < 0 ? null : at;
      };
      const loaded = fieldErrors
        .map((error) => ({ error, at: loadOrder(error) }))
        .filter((e): e is { error: ShownError; at: number } => e.at !== null)
        .sort((a, b) => a.at - b.at)
        .map(({ error }) => error);
      const fileOfNode = (id: bigint): bigint => {
        for (let node = loader.get(id); ; node = loader.get(node.scopeId)) {
          if (node.which === "file" || node.scopeId === 0n || !loader.has(node.scopeId)) return node.id;
        }
      };
      const reachedFiles = new Set([...nodes.all].map(fileOfNode));
      const neededFiles = new Set([...nodes.needed].map(fileOfNode));
      const shownIds = missingIds.filter((line) => {
        const id = fileIdOf(fileOfLine(line));
        return id === null || !reachedFiles.has(id) || neededFiles.has(id);
      });
      const shown = reportedWith(loaded.map((error) => error.line), shownIds);
      if (shown.length > 0) lazy.onErrors(shown.join("\n"));
      return type.asStruct();
    }
    // Errors in the wrapper are errors in the type name; `capnp` shows the last one.
    const wrapperShown = shownPath(entry);
    const lines = lazyResult.result.stderr.split("\n").filter((line) => line.trim() !== "");
    let nameError: string | null = null;
    const otherLines: string[] = [];
    for (const line of lines) {
      const e = ERROR_LINE.exec(line);
      if (e !== null) e[5] = e[5]!.replace(new RegExp(`^'${ROOT_TOP}' has no member named '(.*)'$`), "Not defined: $1");
      if (e === null || e[1] !== wrapperShown) {
        otherLines.push(line);
        continue;
      }
      const column = Number(e[3]) - 1 - ROOT_FIELD_PREFIX.length;
      if (e[2] === "3" && column >= 0 && column < wrapper.offsets.length - 1) {
        const start = wrapper.offsets[column]!;
        const endColumn = e[4] === undefined ? undefined : Number(e[4]) - 1 - ROOT_FIELD_PREFIX.length;
        const end =
          endColumn === undefined ? undefined : wrapper.offsets[Math.min(endColumn, wrapper.offsets.length - 1)]!;
        nameError = end === undefined || end <= start ? `${start + 1}: ${e[5]}` : `${start + 1}-${end}: ${e[5]}`;
      } else {
        nameError = e[5]!;
      }
    }
    if (nameError === null) {
      if (reported.length > 0) lazy.onErrors(reported.join("\n"));
      throw new CapnpError("ARG", otherLines.join("\n"));
    }
    const shownErrors = [...reported, ...otherLines];
    if (shownErrors.length > 0) lazy.onErrors(shownErrors.join("\n"));
    throw new CliUsageError(program, `${typeName}: ${nameError}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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
    const lazyFor = (name: string, reportMissingIds = true, reach: Reach = "input"): LazyCompile => ({
      name,
      reportMissingIds,
      annotations: reach === "graph",
      reach,
      onErrors: (lines) => {
        compileErrors = true;
        writeErr(lines);
      },
      onWarnings: (lines) => writeErr(lines),
    });
    const withCompileStatus = (code: number) => (compileErrors ? 1 : code);

    if (cmd === "encode") {
      const to = deprecatedFormat(flags, "binary");
      const rootSchema = loadRootSchema(args[0]!, args[1]!, flags, lazyFor(args[1]!), `capnp-ts ${cmd}`);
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
      const rootSchema = loadRootSchema(args[0]!, args[1]!, flags, lazyFor(args[1]!, true, "fields"), `capnp-ts ${cmd}`);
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
      const reach: Reach = from === "json" || to === "json" ? "graph" : to === "text" ? "fields" : "input";
      if (formatNeedsSchema(from) || formatNeedsSchema(to)) {
        assertCapnp(
          args.length === 3,
          "ARG",
          `conversion '${spec}' requires <schema-file> and <type>`,
        );
        rootSchema = loadRootSchema(args[1]!, args[2]!, flags, lazyFor(args[2]!, true, reach), `capnp-ts ${cmd}`);
      } else if (args.length === 3) {
        rootSchema = loadRootSchema(args[1]!, args[2]!, flags, lazyFor(args[2]!, true, reach), `capnp-ts ${cmd}`);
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
