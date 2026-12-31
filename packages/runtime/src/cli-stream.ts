/**
 * How `capnp convert` 1.6.1 reads binary and packed input from stdin, with
 * the errors it recovers from: `kj::BufferedInputStreamWrapper` over the file
 * descriptor, `capnp::_::PackedInputStream` on top for packed input, and
 * `InputStreamMessageReader` for each message.
 *
 * Internal to the CLI.
 */

import { loadU32 } from "./endian.ts";
import { CapnpError, WORD_BYTES, assertCapnp } from "./kinds.ts";
import { Message, type SegmentView } from "./message.ts";
import type { TextInputError } from "./text.ts";

type Report = (description: string, location: string) => void;

/** `BufferedInputStreamWrapper` allocates this many bytes when given no buffer. */
const BUFFER_BYTES = 8192;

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
 * for a file or a pipe whose writer has finished. The buffer always holds a
 * slice of the input, so it is kept as the range `start..end`.
 */
export class BufferedInput implements ByteStream {
  report: Report = () => {};
  /** Bytes of the input the descriptor has returned. */
  private pos = 0;
  /** `bufferAvailable`. */
  start = 0;
  end = 0;

  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /** Position of the reader, which with the input decides every later read. */
  state(): string {
    return `${this.pos}:${this.start}:${this.end}`;
  }

  /** Bytes the input can still give, in the buffer or after it. */
  remaining(): number {
    return this.end - this.start + this.bytes.byteLength - this.pos;
  }

  private fdTryRead(maxBytes: number): number {
    const n = Math.min(maxBytes, this.bytes.byteLength - this.pos);
    this.pos += n;
    return n;
  }

  /** `tryGetReadBuffer`; true when the buffer is not empty. */
  tryGetReadBuffer(): boolean {
    if (this.start === this.end) {
      const from = this.pos;
      const n = this.fdTryRead(BUFFER_BYTES);
      this.start = from;
      this.end = from + n;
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
      dst.set(this.bytes.subarray(this.start, this.start + n), at);
      this.start += n;
      return n;
    }
    dst.set(this.bytes.subarray(this.start, this.end), at);
    const fromFirst = available;
    at += fromFirst;
    maxBytes -= fromFirst;
    this.start = this.end;
    const from = this.pos;
    if (maxBytes <= BUFFER_BYTES) {
      const n = this.fdTryRead(BUFFER_BYTES);
      const fromSecond = Math.min(n, maxBytes);
      dst.set(this.bytes.subarray(from, from + fromSecond), at);
      this.start = from + fromSecond;
      this.end = from + n;
      return fromFirst + fromSecond;
    }
    const n = this.fdTryRead(maxBytes);
    dst.set(this.bytes.subarray(from, from + n), at);
    return fromFirst + n;
  }

  skip(bytes: number): void {
    const available = this.end - this.start;
    if (bytes <= available) {
      this.start += bytes;
      return;
    }
    bytes -= available;
    this.start = this.end;
    const from = this.pos;
    const left = this.bytes.byteLength - from;
    if (bytes <= BUFFER_BYTES) {
      // `inner.read(buffer, bytes, 8192)`, then the buffer past `bytes`.
      const n = this.fdTryRead(BUFFER_BYTES);
      if (n < bytes) {
        this.report(`expected n >= minBytes [${n} >= ${bytes}]; Premature EOF`, "kj/io.c++:54");
        this.start = this.end = from + n;
      } else {
        this.start = from + bytes;
        this.end = from + n;
      }
      return;
    }
    // `kj::InputStream::skip` reads 8192 bytes at a time.
    if (bytes <= left) {
      this.pos += bytes;
      return;
    }
    const fullChunks = Math.floor(left / BUFFER_BYTES);
    const amount = Math.min(BUFFER_BYTES, bytes - fullChunks * BUFFER_BYTES);
    this.report(
      `expected n >= minBytes [${left % BUFFER_BYTES} >= ${amount}]; Premature EOF`,
      "kj/io.c++:54",
    );
    this.pos = this.bytes.byteLength;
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
    const src = inner.bytes;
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
    const src = inner.bytes;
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
    bytes - input.bytes.byteLength * expansion <= maxFillBytes;
  // A frame larger than the input can fill is kept as the chunks the reads
  // give, and a segment is allocated only when a pointer reaches it.
  const scratch =
    allowance(totalBytes) && sizes.every((words) => words < MAX_SEGMENT_WORDS)
      ? new Uint8Array(totalBytes)
      : null;
  const chunks: { at: number; data: Uint8Array }[] = [];
  const readInto = (rep: Report, at: number, minBytes: number, maxBytes: number): number => {
    if (scratch !== null) return readAtLeast(stream, rep, scratch, at, minBytes, maxBytes);
    const room = Math.min(maxBytes, input.remaining() * expansion + WORD_BYTES);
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
  bytes: Uint8Array,
  packed: boolean,
  maxFillBytes: number,
): Generator<RecoveredStreamMessage> {
  const input = new BufferedInput(bytes);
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
