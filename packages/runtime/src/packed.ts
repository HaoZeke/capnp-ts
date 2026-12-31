/**
 * Cap'n Proto packed encoding (encoding.html).
 * Encoder matches PackedOutputStream: after tag 0xff, following words with
 * fewer than 2 zero bytes stay in the verbatim run.
 *
 * A framed message is packed as separate chunks. The segment table is one
 * chunk, and each segment is another, because the packed writer issues one
 * write per chunk and a zero or verbatim run does not cross those boundaries.
 */

import { loadI32, loadU32 } from "./endian.ts";
import {
  CapnpError,
  DEFAULT_TRAVERSAL_WORDS,
  MAX_SEGMENTS,
  WORD_BYTES,
} from "./kinds.ts";
import { checkCountLimit, checkDepthLimit } from "./limits.ts";
import { Message } from "./message.ts";
import { MessageBuilder } from "./builder.ts";
import { deepCopyPtrToSlot } from "./copy.ts";

/**
 * Max words `unpack` may expand into (default matches reader traversal budget).
 * Stops a packed message that expands past the traversal budget, such as
 * repeated 0x00 0xff zero runs.
 */
export const MAX_UNPACKED_WORDS = DEFAULT_TRAVERSAL_WORDS;

/** Most bytes that a word packs into: the tag, its 8 bytes and a run count. */
const MAX_PACKED_WORD_BYTES = 10;

/** Most words of a zero or verbatim run behind the word that opens it. */
const MAX_RUN_WORDS = 255;

/** Longest verbatim run that `expand` copies in a loop. For a longer one a view is cheaper. */
const LOOPED_RUN_BYTES = 64;

/** Number of bytes behind each tag: one for each bit that is set. */
const PAYLOAD_BYTES = Uint8Array.from({ length: 256 }, (_, tag) => {
  let count = 0;
  for (let bits = tag; bits !== 0; bits &= bits - 1) count++;
  return count;
});

export interface PackOptions {
  /**
   * When true, treat stream-framed message input like `capnp convert`:
   * parse, compact reachable objects into one segment, then pack.
   * Default is false, so `unpack(pack(x))` keeps the input bytes.
   */
  compactFramed?: boolean;
}

function compactFramedMessage(input: Uint8Array): Uint8Array {
  try {
    const msg = Message.fromFlat(input);
    const b = new MessageBuilder({ forceSingle: true });
    deepCopyPtrToSlot(b, b.rootSlot(), msg.root(), 0);
    return b.toFlat();
  } catch {
    // Not a valid framed message (or not compactable under defaults): pack raw bytes.
    return input;
  }
}

/**
 * Byte ends of the segment table and each segment of the stream frame that
 * starts at `start`, or null when the buffer does not hold a whole frame there.
 */
function frameEnds(
  input: Uint8Array,
  start: number,
  maxSegments = MAX_SEGMENTS,
): number[] | null {
  if (input.length - start < WORD_BYTES) return null;
  const nsegs = loadU32(input, start) + 1;
  if (nsegs > maxSegments) return null;
  let tableBytes = 4 + 4 * nsegs;
  if (tableBytes % WORD_BYTES !== 0) tableBytes += 4;
  let end = start + tableBytes;
  if (end > input.length) return null;
  const ends = [end];
  for (let i = 0; i < nsegs; i++) {
    end += loadU32(input, start + 4 + 4 * i) * WORD_BYTES;
    if (end > input.length) return null;
    ends.push(end);
  }
  return ends;
}

/**
 * Byte ends of every piece of `input` when it is exactly one stream-framed
 * message, or several that each carry at least one word. Null otherwise, so
 * raw word buffers keep a single packing run.
 */
function framedPieceEnds(input: Uint8Array): number[] | null {
  const all: number[] = [];
  let off = 0;
  let frames = 0;
  while (off < input.length) {
    const ends = frameEnds(input, off);
    if (!ends) return null;
    const end = ends[ends.length - 1]!;
    if (frames > 0 || end < input.length) {
      if (end - ends[0]! === 0) return null;
    }
    for (const e of ends) all.push(e);
    off = end;
    frames++;
  }
  return frames > 0 ? all : null;
}

/** True when a little-endian u32 holds a zero byte. */
function hasZeroByte(u: number): boolean {
  return ((u - 0x01010101) & ~u & 0x80808080) !== 0;
}

/**
 * Pack the words from `start` to `end` into `out` from `at` on. Returns the end
 * of what it wrote. A word is read as 2 halves so a full or empty word is
 * one tag, not 8 byte checks.
 */
function packRangeHalves(
  source: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  at: number,
): number {
  let from = start;
  let to = at;
  while (from < end) {
    const a0 = source[from]!;
    const a1 = source[from + 1]!;
    const a2 = source[from + 2]!;
    const a3 = source[from + 3]!;
    const b0 = source[from + 4]!;
    const b1 = source[from + 5]!;
    const b2 = source[from + 6]!;
    const b3 = source[from + 7]!;
    const w0 = (a0 | (a1 << 8) | (a2 << 16) | (a3 << 24)) >>> 0;
    const w1 = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    if ((w0 | w1) === 0) {
      out[to++] = 0;
      from += WORD_BYTES;
      const runStart = from;
      const runEnd = Math.min(end, from + MAX_RUN_WORDS * WORD_BYTES);
      const countAt = to++;
      while (
        from < runEnd &&
        (source[from]! |
          source[from + 1]! |
          source[from + 2]! |
          source[from + 3]! |
          source[from + 4]! |
          source[from + 5]! |
          source[from + 6]! |
          source[from + 7]!) ===
          0
      ) {
        from += WORD_BYTES;
      }
      out[countAt] = (from - runStart) / WORD_BYTES;
      continue;
    }
    if (!hasZeroByte(w0) && !hasZeroByte(w1)) {
      out[to++] = 0xff;
      out[to] = a0;
      out[to + 1] = a1;
      out[to + 2] = a2;
      out[to + 3] = a3;
      out[to + 4] = b0;
      out[to + 5] = b1;
      out[to + 6] = b2;
      out[to + 7] = b3;
      to += WORD_BYTES;
      from += WORD_BYTES;
      const runStart = from;
      const runEnd = Math.min(end, from + MAX_RUN_WORDS * WORD_BYTES);
      const countAt = to++;
      while (from < runEnd && copyVerbatimWord(source, from, out, to)) {
        from += WORD_BYTES;
        to += WORD_BYTES;
      }
      out[countAt] = (from - runStart) / WORD_BYTES;
      continue;
    }
    const tagAt = to++;
    let tag = 0;
    if (a0 !== 0) {
      out[to++] = a0;
      tag |= 1;
    }
    if (a1 !== 0) {
      out[to++] = a1;
      tag |= 2;
    }
    if (a2 !== 0) {
      out[to++] = a2;
      tag |= 4;
    }
    if (a3 !== 0) {
      out[to++] = a3;
      tag |= 8;
    }
    if (b0 !== 0) {
      out[to++] = b0;
      tag |= 16;
    }
    if (b1 !== 0) {
      out[to++] = b1;
      tag |= 32;
    }
    if (b2 !== 0) {
      out[to++] = b2;
      tag |= 64;
    }
    if (b3 !== 0) {
      out[to++] = b3;
      tag |= 128;
    }
    out[tagAt] = tag;
    from += WORD_BYTES;
  }
  return to;
}

/**
 * Copy a word that has fewer than 2 zero bytes. False at the second zero,
 * which is where C++ ends a verbatim run.
 */
function copyVerbatimWord(source: Uint8Array, from: number, out: Uint8Array, to: number): boolean {
  const c0 = source[from]!;
  const c1 = source[from + 1]!;
  const c2 = source[from + 2]!;
  const c3 = source[from + 3]!;
  const d0 = source[from + 4]!;
  const d1 = source[from + 5]!;
  const d2 = source[from + 6]!;
  const d3 = source[from + 7]!;
  const u = (c0 | (c1 << 8) | (c2 << 16) | (c3 << 24)) >>> 0;
  const v = (d0 | (d1 << 8) | (d2 << 16) | (d3 << 24)) >>> 0;
  let zeros = 0;
  if (hasZeroByte(u)) {
    zeros += (c0 === 0 ? 1 : 0) + (c1 === 0 ? 1 : 0) + (c2 === 0 ? 1 : 0) + (c3 === 0 ? 1 : 0);
  }
  if (zeros > 1) return false;
  if (hasZeroByte(v)) {
    zeros += (d0 === 0 ? 1 : 0) + (d1 === 0 ? 1 : 0) + (d2 === 0 ? 1 : 0) + (d3 === 0 ? 1 : 0);
  }
  if (zeros > 1) return false;
  out[to] = c0;
  out[to + 1] = c1;
  out[to + 2] = c2;
  out[to + 3] = c3;
  out[to + 4] = d0;
  out[to + 5] = d1;
  out[to + 6] = d2;
  out[to + 7] = d3;
  return true;
}

/**
 * Byte-by-byte packer. Bun uses this one.
 * A small message left the half-word packer slow on Bun, and a later large
 * struct list stayed near 2.4 ms on that packer. When pack runs every size
 * and the 288 byte scalar message is first, 1 host measured this loop at a
 * median of 0.369 ms on the 229424 byte struct list. 1 later measurement
 * had a median of 0.401 ms. Those rounds were 0.408, 0.517, 0.386, and
 * 0.394 ms.
 */
function packRangeBytes(
  source: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  at: number,
): number {
  let from = start;
  let to = at;
  while (from < end) {
    const tagAt = to++;
    let tag = 0;
    for (let k = 0; k < WORD_BYTES; k++) {
      const byte = source[from + k]!;
      if (byte === 0) continue;
      out[to++] = byte;
      tag |= 1 << k;
    }
    out[tagAt] = tag;
    from += WORD_BYTES;
    if (tag !== 0 && tag !== 0xff) continue;

    const runStart = from;
    const runEnd = Math.min(end, from + MAX_RUN_WORDS * WORD_BYTES);
    const countAt = to++;
    if (tag === 0) {
      while (from < runEnd && (loadI32(source, from) | loadI32(source, from + 4)) === 0) {
        from += WORD_BYTES;
      }
    } else {
      while (from < runEnd && copyFullWord(source, from, out, to)) {
        from += WORD_BYTES;
        to += WORD_BYTES;
      }
    }
    out[countAt] = (from - runStart) / WORD_BYTES;
  }
  return to;
}

/** False at the second zero byte, which is where C++ ends a verbatim run. */
function copyFullWord(source: Uint8Array, from: number, out: Uint8Array, to: number): boolean {
  let zeros = 0;
  for (let k = 0; k < WORD_BYTES; k++) {
    const byte = source[from + k]!;
    if (byte === 0 && ++zeros > 1) return false;
    out[to + k] = byte;
  }
  return true;
}

const packRange =
  (globalThis as { Bun?: unknown }).Bun === undefined ? packRangeHalves : packRangeBytes;

export function pack(input: Uint8Array, opts?: PackOptions): Uint8Array {
  if (input.length % WORD_BYTES !== 0) {
    throw new CapnpError("ARG", "pack input length must be multiple of 8");
  }
  const source = opts?.compactFramed ? compactFramedMessage(input) : input;
  if (source.length % WORD_BYTES !== 0) {
    throw new CapnpError("ARG", "pack source length must be multiple of 8");
  }
  const out = new Uint8Array((source.length / WORD_BYTES) * MAX_PACKED_WORD_BYTES);
  let start = 0;
  let size = 0;
  for (const end of framedPieceEnds(source) ?? [source.length]) {
    size = packRange(source, start, end, out, size);
    start = end;
  }
  return out.slice(0, size);
}

/**
 * The hard packed-frame error stays on the message-reader path.
 * The raw fallback applies unless segment 0 has at least one word.
 */
function startsWithFrame(flat: Uint8Array): boolean {
  const ends = frameEnds(flat, 0, Infinity);
  if (ends === null || ends.length < 2) return false;
  return ends[1]! > ends[0]!;
}

/**
 * End of the packed bytes from `start` on that unpack to exactly `size` bytes.
 * This is one read of the C++ `PackedInputStream`, where a run may not go past
 * the end of the read.
 */
function readEnd(input: Uint8Array, start: number, size: number): number {
  let pos = start;
  let left = size;
  while (left > 0) {
    if (pos >= input.length) throw prematureEof();
    const tag = input[pos++]!;
    pos += PAYLOAD_BYTES[tag]!;
    if (pos > input.length) throw prematureEof();
    left -= WORD_BYTES;
    if (tag !== 0 && tag !== 0xff) continue;

    if (pos >= input.length) throw prematureEof();
    const run = input[pos++]! * WORD_BYTES;
    if (run > left) {
      throw new CapnpError(
        "PACKED",
        `expected runLength <= outEnd - out [${run} <= ${left}]; Packed input did not end cleanly on a segment boundary.`,
      );
    }
    left -= run;
    if (tag === 0xff) {
      pos += run;
      if (pos > input.length) throw prematureEof();
    }
  }
  return pos;
}

/** What C++ throws when packed input ends inside a read, at a tag or inside one. */
function prematureEof(): CapnpError {
  return new CapnpError("PACKED", "Premature EOF");
}

/**
 * Bytes that all tags from `start` on unpack to, added to `size`. Throws before
 * the sum is past `maxWords`.
 */
function unpackedSize(input: Uint8Array, start: number, size: number, maxWords: number): number {
  const maxBytes = maxWords * WORD_BYTES;
  let pos = start;
  let total = size;
  while (pos < input.length) {
    const tag = input[pos++]!;
    total += WORD_BYTES;
    if (total > maxBytes) throw new CapnpError("PACKED", "expanded size exceeds word cap");
    pos += PAYLOAD_BYTES[tag]!;
    if (pos > input.length) throw new CapnpError("PACKED", "truncated tag payload");
    if (tag !== 0 && tag !== 0xff) continue;

    if (pos >= input.length) {
      throw new CapnpError("PACKED", tag === 0 ? "truncated zero run" : "truncated verbatim count");
    }
    const run = input[pos++]! * WORD_BYTES;
    if (tag === 0xff) {
      pos += run;
      if (pos > input.length) throw new CapnpError("PACKED", "truncated verbatim run");
    }
    total += run;
    if (total > maxBytes) throw new CapnpError("PACKED", "expanded size exceeds word cap");
  }
  return total;
}

/** The `size` bytes that the tags from `start` to `end` unpack to. Both have been measured. */
function expand(input: Uint8Array, start: number, end: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let pos = start;
  let at = 0;
  while (pos < end) {
    const tag = input[pos++]!;
    if (tag === 0) {
      at += (1 + input[pos++]!) * WORD_BYTES;
      continue;
    }
    if (tag === 0xff) {
      for (let k = 0; k < WORD_BYTES; k++) out[at++] = input[pos++]!;
      const run = input[pos++]! * WORD_BYTES;
      if (run > LOOPED_RUN_BYTES) {
        out.set(input.subarray(pos, pos + run), at);
        pos += run;
        at += run;
      } else {
        for (let k = 0; k < run; k++) out[at++] = input[pos++]!;
      }
      continue;
    }
    // One step for each bit that is set, the lowest first.
    for (let bits = tag; bits !== 0; bits &= bits - 1) {
      out[at + 31 - Math.clz32(bits & -bits)] = input[pos++]!;
    }
    at += WORD_BYTES;
  }
  return out;
}

/**
 * End and unpacked size of the first message, read the way
 * `InputStreamMessageReader` does: the first word, the rest of the segment
 * table, then all segments at once.
 */
function measureFrame(
  input: Uint8Array,
  maxWords: number,
  start = 0,
  tooLarge: (words: number, maxWords: number) => CapnpError = wordCapError,
): { end: number; size: number } {
  let end = readEnd(input, start, WORD_BYTES);
  const first = expand(input, start, end, WORD_BYTES);
  const others = loadU32(first, 0);
  // InputStreamMessageReader: segmentCount-1 < 511, so at most 511 segments.
  if (others >= 511) {
    throw new CapnpError(
      "FRAMING",
      `expected firstWord[0].get() < 511 [${others} < 511]; Message has too many segments.`,
    );
  }
  let words = loadU32(first, 4);
  let size = WORD_BYTES;
  const rest = Math.ceil(others / 2) * WORD_BYTES;
  if (rest > 0) {
    const tableStart = end;
    end = readEnd(input, tableStart, rest);
    const sizes = expand(input, tableStart, end, rest);
    for (let i = 0; i < others; i++) words += loadU32(sizes, 4 * i);
    size += rest;
  }
  if (words > maxWords) throw tooLarge(words, maxWords);
  end = readEnd(input, end, words * WORD_BYTES);
  size += words * WORD_BYTES;
  return { end, size };
}

function wordCapError(): CapnpError {
  return new CapnpError("PACKED", "expanded size exceeds word cap");
}

function messageTooLarge(words: number, maxWords: number): CapnpError {
  return new CapnpError(
    "FRAMING",
    `expected totalWords <= options.traversalLimitInWords [${words} <= ${maxWords}]; ` +
      "Message is too large.  To increase " +
      "the limit on the receiving end, see capnp::ReaderOptions.",
  );
}

/** Options for {@link readPackedFrame} and {@link readPackedMessage}. */
export interface PackedReadOptions {
  /** Byte offset in `input` where the packed message starts. Default 0, also for `null`. */
  offset?: number;
  /**
   * Most words the segments may hold together, like
   * `ReaderOptions::traversalLimitInWords` (default 8 Mi words). A larger
   * frame throws before anything is allocated. {@link readPackedMessage}
   * also uses it as the traversal budget of the message. `Infinity` is no
   * limit. Any other value that is not a whole number from 0 to
   * `Number.MAX_SAFE_INTEGER` throws `CapnpError("ARG")` before anything is
   * read.
   */
  traversalWords?: number;
}

/** One packed message unpacked to its stream frame. */
export interface PackedFrame {
  /** The segment table and the segments, as `Message.fromFlat` reads them. */
  frame: Uint8Array;
  /** Byte offset in the input just past the packed message. */
  end: number;
}

/**
 * Read one packed message the way C++ `PackedMessageReader` reads it from a
 * buffer. The first word, the rest of the segment table and the segments are
 * separate reads, and a zero or verbatim run may not cross the end of a read.
 * At most 511 segments are allowed. Input after the message is left for the
 * next read.
 *
 * Unlike {@link unpack}, which decodes every tag in the buffer, this throws
 * `CapnpError` for every input that `PackedMessageReader` rejects, including
 * empty input.
 */
export function readPackedFrame(input: Uint8Array, opts?: PackedReadOptions): PackedFrame {
  const start = opts?.offset ?? 0;
  if (!Number.isInteger(start) || start < 0 || start > input.length) {
    throw new CapnpError("ARG", "offset must be a whole number inside the input");
  }
  checkCountLimit("traversalWords", opts?.traversalWords);
  const maxWords = opts?.traversalWords ?? DEFAULT_TRAVERSAL_WORDS;
  const { end, size } = measureFrame(input, maxWords, start, messageTooLarge);
  return { frame: expand(input, start, end, size), end };
}

/**
 * Read one packed message like C++ `PackedMessageReader`. See
 * {@link readPackedFrame} for what is accepted. `depthLimit` is the nesting
 * limit of the message, a C++ `int`. `Infinity` is no limit, and any other
 * value that is not a whole number from -2147483648 to 2147483647 throws
 * `CapnpError("ARG")` before anything is read.
 */
export function readPackedMessage(
  input: Uint8Array,
  opts?: PackedReadOptions & { depthLimit?: number },
): Message {
  checkDepthLimit(opts?.depthLimit);
  const { frame } = readPackedFrame(input, opts);
  return Message.viewFlat(frame, {
    traversalWords: opts?.traversalWords,
    depthLimit: opts?.depthLimit,
  });
}

function hardPackedFrameError(err: unknown): err is CapnpError {
  if (!(err instanceof CapnpError)) return false;
  const m = err.message;
  return (
    m.includes("segment boundary") ||
    m.includes("too many segments") ||
    m.includes("Premature") ||
    m.includes("truncated") ||
    m.includes("overflow")
  );
}

/**
 * Unpack a packed Cap'n Proto buffer.
 *
 * Output matches a flat decode of every tag. When the result opens with a
 * stream frame, the first message must also satisfy the reads that
 * `InputStreamMessageReader` issues: a zero or verbatim run may not straddle
 * the segment table or a segment end. Other inputs that C++
 * `PackedMessageReader` rejects, such as empty input, still unpack here. Use
 * {@link readPackedFrame} or {@link readPackedMessage} to read a message.
 * @param opts.maxWords Cap on expanded words (default {@link MAX_UNPACKED_WORDS}).
 *   Exceeding the cap throws `CapnpError("PACKED")` before unbounded allocation.
 *   `Infinity` is no cap. Any other value that is not a whole number from 0 to
 *   `Number.MAX_SAFE_INTEGER` throws `CapnpError("ARG")` before anything is read.
 */
export function unpack(
  input: Uint8Array,
  opts?: { maxWords?: number },
): Uint8Array {
  checkCountLimit("maxWords", opts?.maxWords);
  const maxWords = opts?.maxWords ?? MAX_UNPACKED_WORDS;
  let frame: { end: number; size: number } | undefined;
  let frameError: unknown;
  try {
    const measured = measureFrame(input, maxWords);
    if (measured.size > maxWords * WORD_BYTES) throw wordCapError();
    frame = measured;
  } catch (err) {
    frameError = err;
  }
  let size: number;
  try {
    size = unpackedSize(input, frame?.end ?? 0, frame?.size ?? 0, maxWords);
  } catch (err) {
    // PackedMessageReader stops after one message when trailing bytes are partial.
    if (frame !== undefined) return expand(input, 0, frame.end, frame.size);
    throw hardPackedFrameError(frameError) ? frameError : err;
  }
  // A complete raw unpack stays byte-for-byte, including a second message.
  const flat = expand(input, 0, input.length, size);
  if (hardPackedFrameError(frameError) && startsWithFrame(flat)) throw frameError;
  return flat;
}
