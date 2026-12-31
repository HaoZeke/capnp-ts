/**
 * How `capnp convert` 1.6.1 reads stdin. Binary and packed input is read
 * with the errors capnp recovers from: `kj::BufferedInputStreamWrapper` over
 * the file descriptor, `capnp::_::PackedInputStream` on top for packed input,
 * and `InputStreamMessageReader` for each message. Text and JSON input is
 * split into messages as `readOneText` and `readOneJson` split it. The input
 * is read in pieces, so memory holds one message and a bounded read buffer.
 *
 * Internal to the CLI.
 */

import { readSync, writeSync } from "node:fs";
import { loadU32 } from "./endian.ts";
import { CapnpError, WORD_BYTES, assertCapnp } from "./kinds.ts";
import { Message, type SegmentView } from "./message.ts";
import type { TextInputError } from "./text.ts";

type Report = (description: string, location: string) => void;

/** `BufferedInputStreamWrapper` allocates this many bytes when given no buffer. */
const BUFFER_BYTES = 8192;

/** Input that is read in pieces. */
export interface ByteSource {
  /** Copy up to `maxBytes` into `dst` at `at`. Fewer bytes mean the input has ended. */
  read(dst: Uint8Array, at: number, maxBytes: number): number;
}

/** A source over bytes already in memory. */
export class ArraySource implements ByteSource {
  private pos = 0;
  private readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  read(dst: Uint8Array, at: number, maxBytes: number): number {
    const n = Math.min(maxBytes, this.bytes.byteLength - this.pos);
    dst.set(this.bytes.subarray(this.pos, this.pos + n), at);
    this.pos += n;
    return n;
  }

  /** The last `back` bytes read and the bytes not read yet, without a copy. */
  rest(back: number): Uint8Array {
    const rest = this.bytes.subarray(this.pos - back);
    this.pos = this.bytes.byteLength;
    return rest;
  }
}

/** `readSync` refuses lengths of 2 GiB and more. */
const MAX_READ_CALL_BYTES = 1 << 30;

let sleepCell: Int32Array | undefined;

/** Wait 1 ms for a descriptor in non-blocking mode. */
function pause(): void {
  sleepCell ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sleepCell, 0, 0, 1);
}

/**
 * Write all of `chunk` to a file descriptor before returning, so output that
 * a slow reader has not taken yet is not queued in memory.
 */
export function writeFdSync(fd: number, chunk: Uint8Array): void {
  let at = 0;
  while (at < chunk.byteLength) {
    try {
      at += writeSync(fd, chunk, at, chunk.byteLength - at);
    } catch (err) {
      if ((err as { code?: unknown }).code !== "EAGAIN") throw err;
      pause();
    }
  }
}

/**
 * A file descriptor read with blocking reads. A read waits until it has every
 * byte asked for or the input ends, so the bytes each read returns do not
 * depend on how the writer of a pipe splits its writes.
 */
export class FdSource implements ByteSource {
  private readonly fd: number;
  private ended = false;

  constructor(fd: number) {
    this.fd = fd;
  }

  read(dst: Uint8Array, at: number, maxBytes: number): number {
    let got = 0;
    while (got < maxBytes && !this.ended) {
      let n: number;
      try {
        n = readSync(this.fd, dst, at + got, Math.min(maxBytes - got, MAX_READ_CALL_BYTES), null);
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code === "EAGAIN") {
          pause();
          continue;
        }
        if (code === "EOF") n = 0;
        else throw err;
      }
      if (n === 0) this.ended = true;
      got += n;
    }
    return got;
  }
}

/** Pieces for skipping and for reading the whole input start at this size. */
const PIECE_MIN_BYTES = 64 * 1024;
/** Largest piece kept in memory by one read. */
const PIECE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A `ByteSource` that can look ahead: it answers whether the input holds at
 * least some number of bytes by reading up to that many and keeping them for
 * later reads.
 */
export class InputQueue implements ByteSource {
  private readonly source: ByteSource;
  private ahead: Uint8Array[] = [];
  private aheadBytes = 0;
  private ended = false;

  constructor(source: ByteSource) {
    this.source = source;
  }

  read(dst: Uint8Array, at: number, maxBytes: number): number {
    let got = 0;
    while (got < maxBytes && this.ahead.length > 0) {
      const head = this.ahead[0]!;
      const n = Math.min(head.byteLength, maxBytes - got);
      dst.set(head.subarray(0, n), at + got);
      got += n;
      this.aheadBytes -= n;
      if (n === head.byteLength) this.ahead.shift();
      else this.ahead[0] = head.subarray(n);
    }
    if (got < maxBytes && !this.ended) {
      const want = maxBytes - got;
      const n = this.source.read(dst, at + got, want);
      if (n < want) this.ended = true;
      got += n;
    }
    return got;
  }

  /** Whether at least `bytes` more bytes can be read. */
  hasAtLeast(bytes: number): boolean {
    while (this.aheadBytes < bytes && !this.ended) {
      const size = Math.min(bytes - this.aheadBytes, PIECE_MAX_BYTES);
      const chunk = new Uint8Array(size);
      const n = this.source.read(chunk, 0, size);
      if (n < size) this.ended = true;
      if (n > 0) {
        this.ahead.push(n === size ? chunk : chunk.slice(0, n));
        this.aheadBytes += n;
      }
    }
    return this.aheadBytes >= bytes;
  }

  /** The number of bytes left, or `limit` when there are at least that many. */
  remainingUpTo(limit: number): number {
    this.hasAtLeast(limit);
    return Math.min(this.aheadBytes, limit);
  }

  /** The first `bytes` bytes left, or all of them when there are fewer, without consuming them. */
  peek(bytes: number): Uint8Array {
    this.hasAtLeast(bytes);
    const out = new Uint8Array(Math.min(bytes, this.aheadBytes));
    let at = 0;
    for (const chunk of this.ahead) {
      if (at === out.byteLength) break;
      const n = Math.min(chunk.byteLength, out.byteLength - at);
      out.set(chunk.subarray(0, n), at);
      at += n;
    }
    return out;
  }

  /** Discard up to `bytes` bytes and return how many there were. */
  skip(bytes: number): number {
    let done = 0;
    while (done < bytes && this.ahead.length > 0) {
      const head = this.ahead[0]!;
      const n = Math.min(head.byteLength, bytes - done);
      done += n;
      this.aheadBytes -= n;
      if (n === head.byteLength) this.ahead.shift();
      else this.ahead[0] = head.subarray(n);
    }
    if (done < bytes && !this.ended) {
      const scratch = new Uint8Array(Math.min(bytes - done, PIECE_MIN_BYTES));
      while (done < bytes) {
        const want = Math.min(bytes - done, scratch.byteLength);
        const n = this.read(scratch, 0, want);
        done += n;
        if (n < want) break;
      }
    }
    return done;
  }

  /** Read everything left. */
  readAll(): Uint8Array {
    if (this.source instanceof ArraySource) {
      const rest = this.source.rest(this.aheadBytes);
      this.ahead = [];
      this.aheadBytes = 0;
      this.ended = true;
      return rest;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    let size = PIECE_MIN_BYTES;
    for (;;) {
      const chunk = new Uint8Array(size);
      const n = this.read(chunk, 0, size);
      if (n > 0) {
        chunks.push(chunk.subarray(0, n));
        total += n;
      }
      if (n < size) break;
      size = Math.min(size * 2, PIECE_MAX_BYTES);
    }
    if (chunks.length === 1) return chunks[0]!;
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }
}

/**
 * A packed byte yields at most 1024 bytes: `00 ff` is 256 zero words.
 * A frame may ask for at most `maxFillBytes` more than its input can give.
 */
const PACKED_EXPANSION = 1024;

interface ByteStream {
  tryRead(dst: Uint8Array, at: number, minBytes: number, maxBytes: number): number;
  skip(bytes: number): void;
}

/** `kj::InputStream::read`: a short read gives zeros for the missing bytes. */
function readAtLeast(
  stream: ByteStream,
  report: Report,
  dst: Uint8Array,
  at: number,
  minBytes: number,
  maxBytes = minBytes,
): number {
  const n = stream.tryRead(dst, at, minBytes, maxBytes);
  if (n >= minBytes) return n;
  report(`expected n >= minBytes [${n} >= ${minBytes}]; Premature EOF`, "kj/io.c++:54");
  dst.fill(0, at + n, at + minBytes);
  return minBytes;
}

/**
 * `kj::BufferedInputStreamWrapper` over `kj::FdInputStream`. A read of the
 * descriptor returns all the bytes asked for that the input still has, as
 * for a file or a pipe whose writer has finished. `bufferAvailable` is the
 * range `start..end` of `buffer`.
 */
export class BufferedInput implements ByteStream {
  report: Report = () => {};
  /** Bytes of the input the descriptor has returned. */
  private pos = 0;
  /** Input offset of `buffer[0]`. */
  private base = 0;
  start = 0;
  end = 0;

  readonly buffer = new Uint8Array(BUFFER_BYTES);
  private readonly source: InputQueue;

  constructor(source: InputQueue) {
    this.source = source;
  }

  /** Position of the reader, which with the input decides every later read. */
  state(): string {
    return `${this.pos}:${this.base + this.start}:${this.base + this.end}`;
  }

  /** Whether the whole input, from its first byte, is at least `bytes` long. */
  lengthAtLeast(bytes: number): boolean {
    return bytes <= this.pos || this.source.hasAtLeast(bytes - this.pos);
  }

  /** Bytes the input can still give, in the buffer or after it, or `limit` when there are more. */
  remainingUpTo(limit: number): number {
    const buffered = this.end - this.start;
    return buffered >= limit ? limit : buffered + this.source.remainingUpTo(limit - buffered);
  }

  private fdTryRead(dst: Uint8Array, at: number, maxBytes: number): number {
    const n = this.source.read(dst, at, maxBytes);
    this.pos += n;
    return n;
  }

  /** Fill the empty buffer with one read. */
  private refill(): number {
    this.base = this.pos;
    return this.fdTryRead(this.buffer, 0, BUFFER_BYTES);
  }

  /** `tryGetReadBuffer`; true when the buffer is not empty. */
  tryGetReadBuffer(): boolean {
    if (this.start === this.end) {
      this.end = this.refill();
      this.start = 0;
    }
    return this.start < this.end;
  }

  /**
   * `getReadBuffer`. Its check at kj/io.c++:118 has no recovery block, so
   * capnp stops with an uncaught exception when the input has ended.
   */
  getReadBuffer(): void {
    if (!this.tryGetReadBuffer()) {
      throw new CapnpError("FRAMING", "expected result.size() > 0 [0 > 0]; Premature EOF");
    }
  }

  tryRead(dst: Uint8Array, at: number, minBytes: number, maxBytes: number): number {
    const available = this.end - this.start;
    if (minBytes <= available) {
      const n = Math.min(available, maxBytes);
      dst.set(this.buffer.subarray(this.start, this.start + n), at);
      this.start += n;
      return n;
    }
    dst.set(this.buffer.subarray(this.start, this.end), at);
    const fromFirst = available;
    at += fromFirst;
    maxBytes -= fromFirst;
    this.start = this.end;
    if (maxBytes <= BUFFER_BYTES) {
      const n = this.refill();
      const fromSecond = Math.min(n, maxBytes);
      dst.set(this.buffer.subarray(0, fromSecond), at);
      this.start = fromSecond;
      this.end = n;
      return fromFirst + fromSecond;
    }
    return fromFirst + this.fdTryRead(dst, at, maxBytes);
  }

  skip(bytes: number): void {
    const available = this.end - this.start;
    if (bytes <= available) {
      this.start += bytes;
      return;
    }
    bytes -= available;
    this.start = this.end;
    if (bytes <= BUFFER_BYTES) {
      // `inner.read(buffer, bytes, 8192)`, then the buffer past `bytes`.
      const n = this.refill();
      if (n < bytes) {
        this.report(`expected n >= minBytes [${n} >= ${bytes}]; Premature EOF`, "kj/io.c++:54");
        this.start = this.end = n;
      } else {
        this.start = bytes;
        this.end = n;
      }
      return;
    }
    // `kj::InputStream::skip` reads 8192 bytes at a time.
    const left = this.source.skip(bytes);
    this.pos += left;
    if (left === bytes) return;
    const fullChunks = Math.floor(left / BUFFER_BYTES);
    const amount = Math.min(BUFFER_BYTES, bytes - fullChunks * BUFFER_BYTES);
    this.report(
      `expected n >= minBytes [${left % BUFFER_BYTES} >= ${amount}]; Premature EOF`,
      "kj/io.c++:54",
    );
  }
}

const PACKED_SOURCE = "capnp/serialize-packed.c++";
const NOT_ON_BOUNDARY = "Packed input did not end cleanly on a segment boundary.";

/**
 * `capnp::_::PackedInputStream`. Like capnp, a read that fails returns what
 * it has without consuming the part of the buffer it decoded, so the next
 * read decodes those bytes again.
 */
class PackedInput implements ByteStream {
  private readonly inner: BufferedInput;

  constructor(inner: BufferedInput) {
    this.inner = inner;
  }

  tryRead(dst: Uint8Array, at: number, minBytes: number, maxBytes: number): number {
    if (maxBytes === 0) return 0;
    const inner = this.inner;
    const src = inner.buffer;
    let out = at;
    const outEnd = at + maxBytes;
    const outMin = at + minBytes;
    if (!inner.tryGetReadBuffer()) return 0;
    let bufStart = inner.start;
    let bufEnd = inner.end;
    let pos = bufStart;
    const refresh = (): void => {
      inner.skip(bufEnd - bufStart);
      inner.getReadBuffer();
      bufStart = inner.start;
      bufEnd = inner.end;
      pos = bufStart;
    };

    for (;;) {
      let tag: number;
      if (bufEnd - pos < 10) {
        if (out >= outMin) {
          inner.skip(pos - bufStart);
          return out - at;
        }
        if (bufEnd === pos) {
          refresh();
          continue;
        }
        tag = src[pos++]!;
        for (let i = 0; i < 8; i++) {
          if (tag & (1 << i)) {
            if (bufEnd === pos) refresh();
            dst[out++] = src[pos++]!;
          } else {
            dst[out++] = 0;
          }
        }
        if (bufEnd === pos && (tag === 0 || tag === 0xff)) refresh();
      } else {
        tag = src[pos++]!;
        for (let i = 0; i < 8; i++) {
          if (tag & (1 << i)) {
            dst[out++] = src[pos++]!;
          } else {
            dst[out++] = 0;
          }
        }
      }

      if (tag === 0) {
        const runLength = src[pos++]! * WORD_BYTES;
        if (runLength > outEnd - out) {
          inner.report(
            `expected runLength <= outEnd - out [${runLength} <= ${outEnd - out}]; ${NOT_ON_BOUNDARY}`,
            `${PACKED_SOURCE}:126`,
          );
          return out - at;
        }
        dst.fill(0, out, out + runLength);
        out += runLength;
      } else if (tag === 0xff) {
        let runLength = src[pos++]! * WORD_BYTES;
        if (runLength > outEnd - out) {
          inner.report(
            `expected runLength <= outEnd - out [${runLength} <= ${outEnd - out}]; ${NOT_ON_BOUNDARY}`,
            `${PACKED_SOURCE}:138`,
          );
          return out - at;
        }
        const inRemaining = bufEnd - pos;
        if (inRemaining >= runLength) {
          dst.set(src.subarray(pos, pos + runLength), out);
          out += runLength;
          pos += runLength;
        } else {
          dst.set(src.subarray(pos, bufEnd), out);
          out += inRemaining;
          runLength -= inRemaining;
          inner.skip(bufEnd - bufStart);
          readAtLeast(inner, inner.report, dst, out, runLength);
          out += runLength;
          if (out === outEnd) return maxBytes;
          inner.getReadBuffer();
          bufStart = inner.start;
          bufEnd = inner.end;
          pos = bufStart;
          continue;
        }
      }

      if (out === outEnd) {
        inner.skip(pos - bufStart);
        return maxBytes;
      }
    }
  }

  skip(bytes: number): void {
    if (bytes === 0) return;
    const inner = this.inner;
    const src = inner.buffer;
    inner.getReadBuffer();
    let bufStart = inner.start;
    let bufEnd = inner.end;
    let pos = bufStart;
    const refresh = (): void => {
      inner.skip(bufEnd - bufStart);
      inner.getReadBuffer();
      bufStart = inner.start;
      bufEnd = inner.end;
      pos = bufStart;
    };

    for (;;) {
      let tag: number;
      if (bufEnd - pos < 10) {
        if (bufEnd === pos) {
          refresh();
          continue;
        }
        tag = src[pos++]!;
        for (let i = 0; i < 8; i++) {
          if (tag & (1 << i)) {
            if (bufEnd === pos) refresh();
            pos++;
          }
        }
        bytes -= WORD_BYTES;
        if (bufEnd === pos && (tag === 0 || tag === 0xff)) refresh();
      } else {
        tag = src[pos++]!;
        for (let i = 0; i < 8; i++) {
          if (tag & (1 << i)) pos++;
        }
        bytes -= WORD_BYTES;
      }

      if (tag === 0) {
        const runLength = src[pos++]! * WORD_BYTES;
        if (runLength > bytes) {
          inner.report(
            `expected runLength <= bytes [${runLength} <= ${bytes}]; ${NOT_ON_BOUNDARY}`,
            `${PACKED_SOURCE}:252`,
          );
          return;
        }
        bytes -= runLength;
      } else if (tag === 0xff) {
        let runLength = src[pos++]! * WORD_BYTES;
        if (runLength > bytes) {
          inner.report(
            `expected runLength <= bytes [${runLength} <= ${bytes}]; ${NOT_ON_BOUNDARY}`,
            `${PACKED_SOURCE}:263`,
          );
          return;
        }
        bytes -= runLength;
        const inRemaining = bufEnd - pos;
        if (inRemaining > runLength) {
          pos += runLength;
        } else {
          runLength -= inRemaining;
          inner.skip(bufEnd - bufStart + runLength);
          if (bytes === 0) return;
          inner.getReadBuffer();
          bufStart = inner.start;
          bufEnd = inner.end;
          pos = bufStart;
          continue;
        }
      }

      if (bytes === 0) {
        inner.skip(pos - bufStart);
        return;
      }
    }
  }
}

/** `SEGMENT_WORD_COUNT_BITS` is 29. */
const MAX_SEGMENT_WORDS = 2 ** 29;

const EMPTY = new Uint8Array(0);

const NO_ROOT_POINTER =
  "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.";

export interface RecoveredStreamMessage {
  readonly message: Message;
  /** The first error capnp recovers from while it builds the reader. */
  readonly error?: TextInputError;
  /**
   * Destroys the reader, which reads the rest of the frame, and returns the
   * first error of that read.
   */
  readonly finish: () => TextInputError | undefined;
}

/**
 * One `InputStreamMessageReader`. capnp reads the segments after the first
 * when a pointer first reaches them and the rest of the frame when the
 * reader is destroyed, so this reads them at the same points.
 */
function readStreamMessage(
  input: BufferedInput,
  stream: ByteStream,
  maxFillBytes: number,
  expansion: number,
): RecoveredStreamMessage {
  let error: TextInputError | undefined;
  const report: Report = (description, location) => {
    error ??= { description, location };
  };
  input.report = report;

  const first = new Uint8Array(8);
  readAtLeast(stream, report, first, 0, 8);
  const countMinusOne = loadU32(first, 0);
  let segmentCount = (countMinusOne + 1) >>> 0;
  let segment0Words = loadU32(first, 4);
  let totalWords = segment0Words;
  if (countMinusOne >= 511) {
    report(
      `expected firstWord[0].get() < 511 [${countMinusOne} < 511]; Message has too many segments.`,
      "capnp/serialize.c++:196",
    );
    segmentCount = 1;
    segment0Words = 0;
  }
  const sizes = [segment0Words];
  if (segmentCount > 1) {
    const table = new Uint8Array((segmentCount & ~1) * 4);
    readAtLeast(stream, report, table, 0, table.byteLength);
    for (let i = 0; i < segmentCount - 1; i++) {
      const size = loadU32(table, 4 * i);
      sizes.push(size);
      totalWords += size;
    }
  }
  const totalBytes = totalWords * WORD_BYTES;
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const words of sizes) {
    starts.push(offset);
    offset += words * WORD_BYTES;
    ends.push(offset);
  }
  const allowance = (bytes: number): boolean =>
    bytes <= maxFillBytes || input.lengthAtLeast(Math.ceil((bytes - maxFillBytes) / expansion));
  // A frame larger than the input can fill is kept as the chunks the reads
  // give, and a segment is allocated only when a pointer reaches it.
  const scratch =
    allowance(totalBytes) && sizes.every((words) => words < MAX_SEGMENT_WORDS)
      ? new Uint8Array(totalBytes)
      : null;
  const chunks: { at: number; data: Uint8Array }[] = [];
  const readInto = (rep: Report, at: number, minBytes: number, maxBytes: number): number => {
    if (scratch !== null) return readAtLeast(stream, rep, scratch, at, minBytes, maxBytes);
    const needed = Math.max(0, Math.ceil((maxBytes - WORD_BYTES) / expansion));
    const room = Math.min(maxBytes, input.remainingUpTo(needed) * expansion + WORD_BYTES);
    const buf = new Uint8Array(room);
    const n = readAtLeast(stream, rep, buf, 0, minBytes, maxBytes);
    chunks.push({ at, data: buf.subarray(0, Math.min(n, room)) });
    return n;
  };
  const materialize = (id: number): SegmentView => {
    const words = sizes[id]!;
    // ReaderArena's verifySegment, a check without a recovery block.
    if (words >= MAX_SEGMENT_WORDS) {
      throw new CapnpError("FRAMING", `segment is too large; size = ${words}`);
    }
    assertCapnp(allowance(words * WORD_BYTES), "FRAMING", "truncated segment body in stream");
    const data = new Uint8Array(words * WORD_BYTES);
    for (const chunk of chunks) {
      const from = Math.max(chunk.at, starts[id]!);
      const to = Math.min(chunk.at + chunk.data.byteLength, ends[id]!);
      if (from < to) {
        data.set(chunk.data.subarray(from - chunk.at, to - chunk.at), from - starts[id]!);
      }
    }
    return { data, words };
  };

  // Until a pointer reaches it, a segment that is not allocated yet is an
  // empty placeholder; the wrapper below swaps in the segment first.
  const segments: SegmentView[] = sizes.map((words, id) =>
    scratch === null
      ? { data: EMPTY, words: 0 }
      : { data: scratch.subarray(starts[id]!, ends[id]!), words },
  );
  let readPos = -1;
  if (segmentCount === 1) {
    readInto(report, 0, totalBytes, totalBytes);
  } else {
    readPos = readInto(report, 0, segment0Words * WORD_BYTES, totalBytes);
  }
  if (segment0Words === 0) {
    report(NO_ROOT_POINTER, "capnp/message.c++:99");
    // `Message` needs a first word; a zero word reads as the empty struct.
    segments[0] = { data: new Uint8Array(WORD_BYTES), words: 1 };
  } else if (scratch === null) {
    segments[0] = materialize(0);
  }
  const constructorError = error;

  const message = Message.fromSegments(segments, {
    traversalWords: Infinity,
    depthLimit: Infinity,
    segmentLimit: 512,
  });
  const lazyReport: Report = (description, location) => {
    if (message.onRecoverable !== undefined) message.recover(description, location);
    else report(description, location);
  };
  if (scratch === null || (readPos >= 0 && readPos < totalBytes)) {
    // `InputStreamMessageReader::getSegment` and ReaderArena run when a
    // pointer first reaches a segment. `Message` has no hook for that, so the
    // segment array is wrapped.
    const ready = sizes.map(() => scratch !== null);
    const lazy = new Proxy(message.segs, {
      get(target, prop, receiver) {
        if (typeof prop === "string") {
          const id = Number(prop);
          if (id >= 1 && id < target.length) {
            if (readPos >= 0 && readPos < ends[id]!) {
              input.report = lazyReport;
              readPos += readInto(lazyReport, readPos, ends[id]! - readPos, totalBytes - readPos);
            }
            if (!ready[id]) {
              target[id] = materialize(id);
              ready[id] = true;
            }
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    (message as { segs: SegmentView[] }).segs = lazy;
  }

  let finished = false;
  const finish = (): TextInputError | undefined => {
    if (finished) return undefined;
    finished = true;
    let trailing: TextInputError | undefined;
    const trailingReport: Report = (description, location) => {
      trailing ??= { description, location };
    };
    input.report = trailingReport;
    if (readPos >= 0) {
      stream.skip(totalBytes - readPos);
      readPos = totalBytes;
    }
    return trailing;
  };
  return { message, error: constructorError, finish };
}

/**
 * The messages `capnp convert` reads from binary or packed input, each with
 * the first error capnp recovers from.
 * capnp reads messages until the input ends. A packed read that fails can
 * leave the input where it was, and then capnp converts the same message
 * without end; this stops with a FRAMING error after that message.
 */
export function* readRecoveringStream(
  source: InputQueue,
  packed: boolean,
  maxFillBytes: number,
): Generator<RecoveredStreamMessage> {
  const input = new BufferedInput(source);
  const stream: ByteStream = packed ? new PackedInput(input) : input;
  const expansion = packed ? PACKED_EXPANSION : 1;
  while (input.tryGetReadBuffer()) {
    const before = input.state();
    const next = readStreamMessage(input, stream, maxFillBytes, expansion);
    yield next;
    next.finish();
    if (input.state() === before) {
      throw new CapnpError(
        "FRAMING",
        "packed input does not advance; capnp 1.6.1 converts this message again without end",
      );
    }
  }
}

/** `readOneText` and `readOneJson` consume one `tryGetReadBuffer` at a time. */
const TEXT_PIECE_BYTES = 8192;

/** The input as strings of one character per byte, one piece at a time. */
function* latin1Pieces(source: InputQueue): Generator<string> {
  const buf = new Uint8Array(TEXT_PIECE_BYTES);
  for (;;) {
    const n = source.read(buf, 0, TEXT_PIECE_BYTES);
    if (n > 0) yield String.fromCharCode.apply(null, buf.subarray(0, n) as unknown as number[]);
    if (n < TEXT_PIECE_BYTES) return;
  }
}

/**
 * `splitTextMessages` over input read in pieces: each message is yielded
 * once the `(` of the next one or the end of the input is read.
 */
export function* readTextMessages(source: InputQueue): Generator<string> {
  let comment = false;
  let depth = 0;
  let sawClose = false;
  let parts: string[] = [];
  for (const piece of latin1Pieces(source)) {
    let start = 0;
    for (let i = 0; i < piece.length; i++) {
      const c = piece[i]!;
      if (comment) {
        if (c === "\n") comment = false;
      } else if (c === "#") {
        comment = true;
      } else if (c === "(") {
        if (depth === 0 && sawClose) {
          parts.push(piece.slice(start, i));
          yield parts.join("");
          parts = [];
          start = i;
          sawClose = false;
        }
        depth++;
      } else if (c === ")" && depth > 0) {
        depth--;
        if (depth === 0) sawClose = true;
      }
    }
    if (start < piece.length) parts.push(piece.slice(start));
  }
  if (parts.length > 0) yield parts.join("");
}

/**
 * `splitJsonMessages` over input read in pieces: each message is yielded
 * once the `{` of the next one or the end of the input is read.
 */
export function* readJsonMessages(source: InputQueue): Generator<string> {
  let state: "normal" | "slash" | "comment" = "normal";
  let depth = 0;
  let sawClose = false;
  let parts: string[] = [];
  for (const piece of latin1Pieces(source)) {
    let start = 0;
    for (let i = 0; i < piece.length; i++) {
      const c = piece[i]!;
      if (state === "comment") {
        if (c === "\n") state = "normal";
        continue;
      }
      if (state === "slash" && c === "/") {
        state = "comment";
        continue;
      }
      if (c === "#") {
        state = "comment";
      } else if (c === "/") {
        state = "slash";
      } else if (c === "{") {
        if (depth === 0 && sawClose) {
          parts.push(piece.slice(start, i));
          yield parts.join("");
          parts = [];
          start = i;
          state = "normal";
          sawClose = false;
        }
        depth++;
      } else if (c === "}" && depth > 0) {
        depth--;
        if (depth === 0) sawClose = true;
      }
    }
    if (start < piece.length) parts.push(piece.slice(start));
  }
  if (parts.length > 0) yield parts.join("");
}
