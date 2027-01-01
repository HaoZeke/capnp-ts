/**
 * Cap'n Proto message reader: stream framing, far resolution, struct/list access.
 *
 * Stream framing (encoding.html):
 *   u32 segmentCountMinusOne
 *   u32 sizes[segmentCount]  (words)
 *   pad to 8-byte boundary
 *   segment0 bytes ...
 */

import { checkCountLimit, checkDepthLimit, nestingLimitMessage } from "./limits.ts";
import {
  bitsToF32,
  bitsToF64,
  f32ToBits,
  f64ToBits,
  loadF32,
  loadF64,
  loadU16,
  loadU32,
  loadU64,
  storeU32,
} from "./endian.ts";
import {
  countOf,
  dwordsOf,
  esizeOf,
  hiOf,
  idOf,
  isDoubleFar,
  kindOf,
  loOf,
  offsetOf,
  padOf,
  pwordsOf,
  tagCountOf,
} from "./halves.ts";
import {
  CapnpError,
  type CapnpErrorCode,
  DEFAULT_DEPTH_LIMIT,
  DEFAULT_TRAVERSAL_WORDS,
  ElemSize,
  MAX_SEGMENTS,
  PtrKind,
  WORD_BYTES,
  WireKind,
  assertCapnp,
  listStepBits,
} from "./kinds.ts";
import { callRecoverable, copyReadLog, markRecoveredDefault, recoveries, sizeWalkState } from "./copy-reads.ts";
import { HOST_LE, hasIntrinsicLength, uint8Bytes } from "./typed-array.ts";
import { decodeUtf8, textNotNulMessage } from "./wire-text.ts";

const EMPTY_DATA = new Uint8Array(0);
/** A DataView of one segment's bytes. It is good while that segment's `data` is still `src`. */
class SegDataView {
  readonly src: Uint8Array;
  readonly view: DataView;

  constructor(src: Uint8Array, view: DataView) {
    this.src = src;
    this.view = view;
  }
}

/**
 * DataView of `buf`, which must be `msg.segs[seg].data` now, or null when it
 * cannot be cached. Set by `Message`, which holds the cache.
 */
let segDataView: (msg: Message, seg: number, buf: Uint8Array) => DataView | null;

/** Byte that holds bit `bit`. A shift would wrap an index from 2^32 on into a live byte. */
function byteOfBit(bit: number): number {
  return bit < 0x80000000 ? bit >>> 3 : Math.floor(bit / 8);
}

/** Data bits of a non-composite element. Pointer lists contribute 0 data bits. */
function listDataBits(esize: number): number {
  switch (esize) {
    case ElemSize.Void:
      return 0;
    case ElemSize.Bit:
      return 1;
    case ElemSize.Byte:
      return 8;
    case ElemSize.TwoBytes:
      return 16;
    case ElemSize.FourBytes:
      return 32;
    case ElemSize.EightBytes:
      return 64;
    default:
      return 0;
  }
}

export interface SegmentView {
  readonly data: Uint8Array;
  readonly words: number;
}

export type SegmentInput = Uint8Array | SegmentView;

function asView(s: SegmentInput): SegmentView {
  if (s instanceof Uint8Array) {
    assertCapnp(s.byteLength % WORD_BYTES === 0, "FRAMING", "segment not word-aligned");
    return { data: s, words: s.byteLength / WORD_BYTES };
  }
  assertCapnp(
    Number.isFinite(s.words) && s.words >= 0 && (s.words | 0) === s.words,
    "FRAMING",
    "bad segment word count",
  );
  assertCapnp(
    s.data.byteLength >= s.words * WORD_BYTES,
    "FRAMING",
    "segment buffer shorter than words*8",
  );
  return s;
}

/** An error capnp reports and then recovers from while reading. */
export interface RecoverableReadError {
  readonly description: string;
  readonly location: string;
}

/**
 * Limits of a message read. `Infinity` turns a limit off. Any other value
 * outside the range given for it throws `CapnpError("ARG")` before anything
 * is read.
 */
export interface FlatOptions {
  /**
   * Words the reads may traverse, like `ReaderOptions::traversalLimitInWords`
   * (default 8 Mi words). A whole number from 0 to `Number.MAX_SAFE_INTEGER`.
   */
  traversalWords?: number;
  /**
   * Pointer depth the reads may reach, like `ReaderOptions::nestingLimit`
   * (default 64). A C++ `int`: a whole number from -2147483648 to 2147483647.
   */
  depthLimit?: number;
  /** Most segments a frame may have. A whole number from 0 to `Number.MAX_SAFE_INTEGER`. */
  maxSegments?: number;
  /**
   * Set as {@link Message.onRecoverable} before the frame is read. A frame
   * that ends early or whose segment count overflows is then reported there
   * with the C++ 1.6.1 text and `capnp/serialize.c++` line, and the message
   * keeps the segments read before it, as `FlatArrayMessageReader` does.
   * Without it these frames throw.
   */
  onRecoverable?: (error: RecoverableReadError) => void;
}

/**
 * The root `p` read when `recoveries.count` was `before`: a null that the read
 * recovered to is C++'s default reader and comes back marked.
 */
function rootRead(p: Ptr, before: number): Ptr {
  if (p.kind !== PtrKind.Null || recoveries.count === before) return p;
  return markRecoveredDefault(Ptr.nullPtr(p.msg, p.seg, p.word, p.depth));
}

export class Message {
  /** Internal segment views (data + word count). */
  readonly segs: SegmentView[];
  traversalLeft: number;
  readonly depthLimit: number;
  owned?: Uint8Array;
  /**
   * Receives errors capnp recovers from while reading, after which the read
   * continues with capnp's fallback. Without a handler they are thrown.
   */
  onRecoverable?: (error: RecoverableReadError) => void;
  /**
   * Reader cap table. Null means there is none, as with FlatArrayMessageReader.
   * A null entry is an empty slot. Both make extractCap fail.
   */
  capSlots: unknown[] | null = null;
  /**
   * Words the copy path charges after the size pass. Null charges them at
   * once. `canonicalize` collects them here, because capnp-C++ walks the
   * whole message in `totalSize` before `copyPointer` charges them.
   */
  deferredCopyWords: number | null = null;
  /**
   * Set while `canonicalize` reads the message as the C++ copy alone reads
   * it, after `totalSize`: copy reads charge only what `copyPointer` charges.
   * A recovering copy sets it with `withCopyOnly` for each pointer it reads,
   * and `onRecoverable` handlers run with it unset.
   * @internal
   */
  copyOnly = false;
  /**
   * Views of segment data for the 64-bit list getters. A builder replaces a
   * segment's `data` when it grows, so an entry is used only while its `src`
   * is the segment's current `data`.
   */
  #dataViews: (SegDataView | undefined)[] | null = null;

  static {
    segDataView = (msg, seg, buf) => {
      const v = msg.#dataViews?.[seg];
      return v !== undefined && v.src === buf ? v.view : msg.newDataView(seg, buf);
    };
  }

  private newDataView(seg: number, buf: Uint8Array): DataView | null {
    const bytes = uint8Bytes(buf);
    // A DataView keeps the length it was made with, while `buf` can follow a
    // buffer that shrinks or grows. The getters bound reads by `buf.length`,
    // so it must be the live intrinsic length.
    if (
      bytes === null ||
      bytes.buffer.resizable === true ||
      bytes.buffer.growable === true ||
      bytes.byteLength !== buf.length ||
      !hasIntrinsicLength(buf)
    ) {
      return null;
    }
    const v = new SegDataView(buf, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    (this.#dataViews ??= [])[seg] = v;
    return v.view;
  }

  private constructor(
    segs: SegmentView[],
    opts?: {
      traversalWords?: number;
      depthLimit?: number;
      owned?: Uint8Array;
      onRecoverable?: (error: RecoverableReadError) => void;
    },
  ) {
    this.segs = segs;
    this.traversalLeft = opts?.traversalWords ?? DEFAULT_TRAVERSAL_WORDS;
    this.depthLimit = opts?.depthLimit ?? DEFAULT_DEPTH_LIMIT;
    this.owned = opts?.owned;
    this.onRecoverable = opts?.onRecoverable;
  }

  get segmentCount(): number {
    return this.segs.length;
  }

  /**
   * Segment bodies as Uint8Array views (used by serializeToFlat and tests).
   * Each buffer length is words * 8.
   */
  get segments(): Uint8Array[] {
    return this.segs.map((s) => s.data.subarray(0, s.words * WORD_BYTES));
  }

  /**
   * Parse stream-framed message, copying so the input buffer may be reused.
   * capnp-C++ `FlatArrayMessageReader` has no segment cap. Pass
   * `maxSegments` to apply one. `InputStreamMessageReader` and the packed
   * reader cap the count at 511.
   */
  static fromFlat(data: Uint8Array, opts?: FlatOptions): Message {
    return Message.parseFlat(data, true, opts);
  }

  /** Zero-copy view of stream-framed message; data must outlive the Message. */
  static viewFlat(data: Uint8Array, opts?: FlatOptions): Message {
    return Message.parseFlat(data, false, opts);
  }

  /**
   * Attach already-separated segments (no framing). Accepts raw Uint8Array
   * buffers or `{ data, words }` views. Buffers must outlive the Message.
   * `traversalWords` and `depthLimit` are as in {@link FlatOptions}.
   * `segmentLimit` (default 512) is the most segments allowed, a whole number
   * from 0 to `Number.MAX_SAFE_INTEGER` or `Infinity`. Any other value throws
   * `CapnpError("ARG")` before anything is read.
   */
  static fromSegments(
    segs: SegmentInput[],
    opts?: { traversalWords?: number; depthLimit?: number; segmentLimit?: number },
  ): Message {
    checkReadLimits(opts);
    checkCountLimit("segmentLimit", opts?.segmentLimit);
    const limit = opts?.segmentLimit ?? MAX_SEGMENTS;
    assertCapnp(segs.length > 0 && segs.length <= limit, "FRAMING");
    const views = segs.map(asView);
    for (let i = 0; i < views.length; i++) {
      const s = views[i]!;
      assertCapnp(s.data && (s.words > 0 || i > 0), "FRAMING");
    }
    return new Message(views, opts);
  }

  /**
   * The root pointer. `elementSize` (an `ElemSize`) is the element size a
   * list read expects, checked as C++ `getRoot<List<T>>()` checks it.
   * With `onRecoverable` set, a missing root pointer or a traversal budget of
   * 0 is reported there and the root reads as null, as in C++.
   */
  root(expected?: "struct" | "text" | "data" | "copy" | "list", elementSize?: number): Ptr {
    const before = recoveries.count;
    if (this.segs.length === 0 || this.segs[0]!.words < 1) {
      if (!this.onRecoverable) throw new CapnpError("FRAMING", NO_ROOT_MSG);
      this.recover(NO_ROOT_MSG, "capnp/message.c++:99");
      return markRecoveredDefault(Ptr.nullPtr(this, 0, 0, 0));
    }
    // With `onRecoverable` set, C++ records a root word `getRootInternal`
    // cannot pay for and reads the default. `PointerReader::getRoot` records
    // its own failed charge and then throws: its recovery block does not leave
    // the check.
    if (this.onRecoverable && this.traversalLeft < 2) {
      if (this.traversalLeft < 1) {
        this.recover(TRAVERSAL_MSG, "capnp/arena.c++:153");
        this.recover(NO_ROOT_MSG, "capnp/message.c++:99");
        return markRecoveredDefault(Ptr.nullPtr(this, 0, 0, 0));
      }
      this.traversalLeft -= 1;
      this.recover(TRAVERSAL_MSG, "capnp/arena.c++:153");
      throw new CapnpError("TRAVERSAL", ROOT_OOB_MSG);
    }
    // C++ charges the root word in MessageReader::getRootInternal and again
    // in PointerReader::getRoot. Nesting limit 0 rejects this read.
    if (elementSize !== undefined) {
      assertElementSize(elementSize);
      const p = resolvePtr(this, 0, 0, 0, 2, expected);
      return rootRead(listOfSize(this, p, elementSize) ? p : Ptr.nullPtr(this, 0, 0, 0), before);
    }
    if (expected !== undefined) return rootRead(resolvePtr(this, 0, 0, 0, 2, expected), before);
    const traversalLeft = this.traversalLeft;
    try {
      return rootRead(resolvePtr(this, 0, 0, 0, 2), before);
    } catch (err) {
      // C++ reads a root with getRoot<T> of a struct type, which rejects an
      // OTHER pointer on its kind before it looks at the other bits.
      if (err instanceof CapnpError && err.message === "Unknown pointer type.") {
        this.traversalLeft = traversalLeft;
        return rootRead(resolvePtr(this, 0, 0, 0, 2, "struct"), before);
      }
      throw err;
    }
  }

  /** Word count of segment `seg`. */
  segWords(seg: number): number {
    return this.segs[seg]?.words ?? 0;
  }

  /** Read little-endian u64 at segment/word (no traversal charge). */
  readWord(seg: number, word: number): bigint {
    const s = this.segs[seg];
    assertCapnp(!!s, "SEGMENT");
    assertCapnp(word >= 0 && word < s.words, "BOUNDS");
    return loadU64(s.data, word * WORD_BYTES);
  }

  recover(description: string, location: string): void {
    if (!this.onRecoverable) throw new CapnpError("KIND", description);
    callRecoverable(this.onRecoverable, { description, location });
  }

  /**
   * A schema mismatch that capnp-C++ reports through its exception callback
   * before it reads the default. Passes it to `onRecoverable`, or throws it
   * with `code` when there is no handler. `line` is the check in layout.c++.
   * @internal
   */
  recoverMismatch(code: CapnpErrorCode, description: string, line: number): void {
    const handler = this.onRecoverable;
    if (handler === undefined) throw new CapnpError(code, description);
    callRecoverable(handler, { description, location: `capnp/layout.c++:${line}` });
  }

  /** Re-frame segments into a stream buffer. */
  copyFlat(): Uint8Array {
    const segs = this.segs;
    assertCapnp(segs.length > 0, "ARG");
    let bodyWords = 0;
    for (const s of segs) bodyWords += s.words;
    let tableBytes = 4 + 4 * segs.length;
    if (tableBytes % 8 !== 0) tableBytes += 4;
    const buf = new Uint8Array(tableBytes + bodyWords * WORD_BYTES);
    storeU32(buf, 0, segs.length - 1);
    for (let i = 0; i < segs.length; i++) {
      storeU32(buf, 4 + 4 * i, segs[i]!.words);
    }
    let off = tableBytes;
    for (const s of segs) {
      const nbytes = s.words * WORD_BYTES;
      if (nbytes) buf.set(s.data.subarray(0, nbytes), off);
      off += nbytes;
    }
    return buf;
  }

  charge(words: number): void {
    if (words > this.traversalLeft) throw new CapnpError("TRAVERSAL", TRAVERSAL_MSG);
    this.traversalLeft -= words;
  }

  remainingTraversal(): number {
    return this.traversalLeft;
  }

  private static parseFlat(data: Uint8Array, copy: boolean, opts?: FlatOptions): Message {
    checkReadLimits(opts);
    checkCountLimit("maxSegments", opts?.maxSegments);
    const limits = {
      traversalWords: opts?.traversalWords,
      depthLimit: opts?.depthLimit,
      onRecoverable: opts?.onRecoverable,
    };
    // A frame error is reported to the handler, and the message keeps the
    // segments read before it, as `FlatArrayMessageReader` returns early.
    const frameError = (description: string, line: number): void => {
      if (!opts?.onRecoverable) throw new CapnpError("FRAMING", description);
      opts.onRecoverable({ description, location: `capnp/serialize.c++:${line}` });
    };
    // Fewer than one word is an empty message. `FlatArrayMessageReader` returns
    // without segments, and `isCanonical` is false.
    if (data.length < 8) return new Message([], limits);
    const first = loadU32(data, 0);
    // FlatArrayMessageReader rejects only the uint32 wrap, not a 511 cap.
    if (first === 0xffffffff) {
      frameError("expected segmentCount != 0 [0 != 0]; Message segment count too large, caused overflow.", 47);
      return new Message([], limits);
    }
    const nsegs = first + 1;
    if (opts?.maxSegments != null) {
      assertCapnp(nsegs <= opts.maxSegments, "FRAMING", "Message has too many segments.");
    }
    let tableBytes = 4 + 4 * nsegs;
    if (tableBytes % 8 !== 0) tableBytes += 4;
    const arrayWords = Math.floor(data.length / WORD_BYTES);
    // FlatArrayMessageReader::init sizes the table as segmentCount/2 + 1 words.
    let offset = Math.floor(nsegs / 2) + 1;
    if (arrayWords < offset) {
      frameError(
        `expected array.size() >= offset [${arrayWords} >= ${offset}]; Message ends prematurely in segment table.`,
        51,
      );
      return new Message([], limits);
    }

    const sizes: number[] = [];
    for (let i = 0; i < nsegs; i++) {
      const segmentSize = loadU32(data, 4 + 4 * i);
      if (arrayWords - offset < segmentSize) {
        const text = `expected array.size() - offset >= segmentSize [${arrayWords - offset} >= ${segmentSize}]; `;
        if (i === 0) {
          frameError(`${text}Message ends prematurely in first segment.`, 58);
          return new Message([], limits);
        }
        // C++ keeps the first segment and drops the others.
        frameError(`${text}Message ends prematurely.`, 73);
        sizes.length = 1;
        break;
      }
      sizes.push(segmentSize);
      offset += segmentSize;
    }
    const totalWords = sizes.reduce((sum, words) => sum + words, 0);
    // FlatArrayMessageReader accepts the segments that are present. The
    // stream reader is what refuses a total past the traversal limit.
    const body = tableBytes + totalWords * WORD_BYTES;

    const owned = copy ? data.slice(0, body) : undefined;
    const base = owned ?? data.subarray(0, body);
    const segs: SegmentView[] = [];
    let off = tableBytes;
    for (const words of sizes) {
      const nbytes = words * WORD_BYTES;
      segs.push({ data: base.subarray(off, off + nbytes), words });
      off += nbytes;
    }
    return new Message(segs, { ...limits, owned });
  }
}

function checkReadLimits(opts?: { traversalWords?: number; depthLimit?: number }): void {
  checkCountLimit("traversalWords", opts?.traversalWords);
  checkDepthLimit(opts?.depthLimit);
}

const OUT_OF_BOUNDS_DETAIL =
  "This usually indicates that the input data was corrupted, used a different encoding " +
  "than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin " +
  "with. Note that this error is NOT due to a schema mismatch; the input is invalid " +
  "regardless of schema.";

function recoverNull(m: Message, description: string, line: number): number {
  m.recover(description, `capnp/layout.c++:${line}`);
  return PtrKind.Null;
}

/**
 * The `PtrKind` of the pointer word at `seg`/`word`, like C++
 * `PointerReader::getPointerType`: far pointers are followed but the target
 * is not bounds-checked, and malformed pointers count as null once the error
 * is reported.
 */
function pointerWordType(m: Message, seg: number, word: number): number {
  const s = m.segs[seg];
  assertCapnp(!!s, "SEGMENT");
  assertCapnp(word >= 0 && word < s.words, "BOUNDS");
  let lo = loOf(s.data, word);
  const hi = hiOf(s.data, word);
  if ((lo | hi) === 0) return PtrKind.Null;
  if (kindOf(lo) === WireKind.Far) {
    const tseg = idOf(hi);
    const toff = padOf(lo);
    if (tseg >= m.segs.length || m.segs[tseg]!.words === 0) {
      return recoverNull(
        m,
        "expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment.",
        580,
      );
    }
    const padWords = isDoubleFar(lo) ? 2 : 1;
    const farOob =
      "expected boundsCheck(segment, ptr, padWords); Message contains out-of-bounds far " +
      `pointer. ${OUT_OF_BOUNDS_DETAIL}`;
    if (toff + padWords > m.segs[tseg]!.words) return recoverNull(m, farOob, 587);
    // `boundsCheck` charges the pad words, as `followFars` does for every read.
    if (padWords > m.traversalLeft && m.onRecoverable !== undefined) {
      m.onRecoverable({ description: TRAVERSAL_MSG, location: "capnp/arena.c++:153" });
      return recoverNull(m, farOob, 587);
    }
    m.charge(padWords);
    const target = m.segs[tseg]!.data;
    const pad = loOf(target, toff);
    if (!isDoubleFar(lo)) {
      lo = pad;
    } else {
      const cseg = idOf(hiOf(target, toff));
      if (cseg >= m.segs.length || m.segs[cseg]!.words === 0) {
        return recoverNull(
          m,
          "expected newSegment != nullptr [0 != nullptr]; Message contains double-far pointer to unknown segment.",
          606,
        );
      }
      if (kindOf(pad) !== WireKind.Far) {
        return recoverNull(
          m,
          `expected pad->kind() == WirePointer::FAR [${kindOf(pad)} == 2]; Second word of double-far pad must be far pointer.`,
          610,
        );
      }
      lo = loOf(target, toff + 1);
    }
  }
  switch (kindOf(lo)) {
    case WireKind.Struct:
      return PtrKind.Struct;
    case WireKind.List:
      return PtrKind.List;
    case WireKind.Far:
      return recoverNull(m, "far pointer not followed?", 2773);
    default:
      if (lo === 3) return PtrKind.Cap;
      return recoverNull(m, "expected ptr->isCapability(); unknown pointer type", 2779);
  }
}

/** A capnp-C++ `KJ_REQUIRE` description, including the compared values. */
function kjExpected(cond: string, detail: string, values?: string): string {
  const bracket = values === undefined ? "" : ` [${values}]`;
  return `expected ${cond}${bracket}; ${detail}`;
}

/** `readStructPointer` when the pointer is not a struct. `wireKind` is the wire enum value. */
export function nonStructPointerMessage(wireKind: number): string {
  return kjExpected(
    "ref->kind() == WirePointer::STRUCT",
    "Schema mismatch: Message contains non-struct pointer where struct pointerwas expected.",
    `${wireKind} == 0`,
  );
}

function nonListBlobMessage(blob: "text" | "data", wireKind: number): string {
  return kjExpected(
    "ref->kind() == WirePointer::LIST",
    `Schema mismatch: Message contains non-list pointer where ${blob} was expected.`,
    `${wireKind} == 1`,
  );
}

function nonBytesBlobMessage(blob: "text" | "data"): string {
  // `ElementSize` is an enum class. capnp-C++ 1.6.1 prints it as "(can't stringify)".
  return kjExpected(
    "ref->listRef.elementSize() == ElementSize::BYTE",
    `Schema mismatch: Message contains list pointer of non-bytes where ${blob} was expected.`,
    "(can't stringify) == (can't stringify)",
  );
}

function resolvedWireKind(p: Ptr): number {
  if (p.kind === PtrKind.List) return WireKind.List;
  if (p.kind === PtrKind.Cap) return WireKind.Cap;
  return WireKind.Struct;
}

const FAR_UNKNOWN = kjExpected(
  "segment != nullptr",
  "Message contains far pointer to unknown segment.",
  "0 != nullptr",
);
const DOUBLE_FAR_UNKNOWN = kjExpected(
  "newSegment != nullptr",
  "Message contains double-far pointer to unknown segment.",
  "0 != nullptr",
);
const FAR_OOB = kjExpected(
  "boundsCheck(segment, ptr, padWords)",
  `Message contains out-of-bounds far pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
const STRUCT_OOB = kjExpected(
  "boundsCheck(segment, ptr, ref->structRef.wordSize())",
  `Message contained out-of-bounds struct pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
const LIST_OOB = kjExpected(
  "boundsCheck(segment, ptr, wordCount)",
  `Message contains out-of-bounds list pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
const TEXT_OOB = kjExpected(
  "boundsCheck(segment, ptr, roundBytesUpToWords(size))",
  `Message contained out-of-bounds text pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
const DATA_OOB = kjExpected(
  "boundsCheck(segment, ptr, roundBytesUpToWords(size))",
  `Message contained out-of-bounds data pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
/** `readListPointer` checks the tag word as well as the element body. */
const COMPOSITE_OOB = kjExpected(
  "boundsCheck(segment, ptr, wordCount + POINTER_SIZE_IN_WORDS)",
  `Message contains out-of-bounds list pointer. ${OUT_OF_BOUNDS_DETAIL}`,
);
const COPY_OOB = `Message contained out-of-bounds list pointer. ${OUT_OF_BOUNDS_DETAIL}`;
const COPY_POINTERS_OOB = kjExpected(
  "boundsCheck(segment, ptr, count * WORDS_PER_POINTER)",
  COPY_OOB,
);
const COPY_COMPOSITE_OOB = kjExpected(
  "boundsCheck(segment, ptr, wordCount + POINTER_SIZE_IN_WORDS)",
  COPY_OOB,
);
const COPY_DATA_OOB = kjExpected("boundsCheck(segment, ptr, totalWords)", COPY_OOB);

type Expect = "struct" | "text" | "data" | "copy" | "list" | "any";

/** A reader C++ built with nestingLimit 0x7fffffff. Negative so a missed check still does not cap it. */
const OPEN_DEPTH = -1;

/** One re-viewed message per source message and depth limit. Pointers differ by depth. */
const defaultViewMessages = new WeakMap<Message, Map<number, Message>>();
const defaultViewPtrs = new WeakMap<Message, Map<string, Ptr>>();

/** `readListPointer` when the pointer is not a list. `wireKind` is the wire enum. */
function listPointerMessage(wireKind: number): string {
  return kjExpected(
    "ref->kind() == WirePointer::LIST",
    "Schema mismatch: Message contains non-list pointer where list pointer was expected.",
    `${wireKind} == 1`,
  );
}

/** A struct, list, text or data read, which capnp-C++ recovers from a schema mismatch. */
function isTypedRead(expected: Expect | undefined): expected is "struct" | "list" | "text" | "data" {
  return expected === "struct" || expected === "list" || expected === "text" || expected === "data";
}

/**
 * A read whose faults `readFault` reports: a typed read, an AnyPointer read
 * (the C++ `getAs` that follows it reports them), or a copy read of a
 * recovering size walk.
 */
function recovers(expected: Expect | undefined): boolean {
  return isTypedRead(expected) || expected === "any" || (expected === "copy" && sizeWalkState.recovering);
}

/**
 * A pointer of `wireKind` where a typed read expected another kind. With
 * `onRecoverable` set the read goes on with the default, as a null pointer.
 */
function kindMismatch(
  m: Message,
  seg: number,
  word: number,
  depth: number,
  expected: "struct" | "list" | "text" | "data",
  wireKind: number,
): Ptr {
  if (expected === "struct") {
    m.recoverMismatch("KIND", nonStructPointerMessage(wireKind), 2198);
  } else if (expected === "list") {
    m.recoverMismatch("KIND", listPointerMessage(wireKind), 2289);
  } else {
    m.recoverMismatch("KIND", nonListBlobMessage(expected, wireKind), expected === "text" ? 2463 : 2523);
  }
  return Ptr.nullPtr(m, seg, word, depth);
}

/** A list of another element size where text or data was expected. */
function bytesMismatch(m: Message, seg: number, word: number, depth: number, blob: "text" | "data"): Ptr {
  m.recoverMismatch("KIND", nonBytesBlobMessage(blob), blob === "text" ? 2468 : 2528);
  return Ptr.nullPtr(m, seg, word, depth);
}

/** Bounds sentence for a list, matching the capnp-C++ read or copy path. */
function listDetail(expected: Expect | undefined, esize: number): string {
  if (expected === "text") return TEXT_OOB;
  if (expected === "data") return DATA_OOB;
  if (expected === "copy") {
    if (esize === ElemSize.Pointer) return COPY_POINTERS_OOB;
    return esize === ElemSize.Composite ? COPY_COMPOSITE_OOB : COPY_DATA_OOB;
  }
  return esize === ElemSize.Composite ? COMPOSITE_OOB : LIST_OOB;
}

function farPadMessage(kind: number): string {
  return kjExpected(
    "pad->kind() == WirePointer::FAR",
    "Second word of double-far pad must be far pointer.",
    `${kind} == 2`,
  );
}

/** The first pad word of a double-far pointer must itself be a far pointer. */
function assertFarPad(kind: number): void {
  if (kind !== WireKind.Far) throw new CapnpError("KIND", farPadMessage(kind));
}
/** A struct or list spends one level. Text, data, and an already-open reader do not. */
function enforceNesting(m: Message, depth: number, expected?: Expect): void {
  if (depth < 0 || expected === "text" || expected === "data") return;
  if (depth >= m.depthLimit) {
    throw new CapnpError("DEPTH", nestingLimitMessage(m.depthLimit - depth, expected === "copy"));
  }
}

/**
 * A malformed pointer met by a read. A struct, list, text or data read
 * reports it through `recoverMismatch`, so with `onRecoverable` set it goes
 * on with the default as capnp-C++ does. Other reads throw. False once
 * reported.
 */
function readFault(
  m: Message,
  expected: Expect | undefined,
  code: CapnpErrorCode,
  description: string,
  line: number,
): false {
  if (!recovers(expected)) throw new CapnpError(code, description);
  m.recoverMismatch(code, description, line);
  return false;
}

const TRAVERSAL_MSG = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
const NO_ROOT_MSG =
  "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.";
const ROOT_OOB_MSG =
  "expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds.";
const AMPLIFIED_VOID = kjExpected(
  "amplifiedRead(segment, elementCount * (ONE * WORDS / ELEMENTS))",
  "Message contains amplified list pointer.",
);
const AMPLIFIED_COPY = kjExpected(
  "amplifiedRead(srcSegment, elementCount * (ONE * WORDS / ELEMENTS))",
  "Message contains amplified list pointer.",
);
const AMPLIFIED_STRUCTS = kjExpected(
  "amplifiedRead(segment, size * (ONE * WORDS / ELEMENTS))",
  "Message contains amplified list pointer.",
);

/**
 * Charge `words` for a read that `readFault` may recover. Past the limit,
 * capnp-C++ `ReadLimiter::canRead` charges nothing and reports the limit,
 * then the check that called it fails with `description`.
 */
function chargeRead(
  m: Message,
  words: number,
  expected: Expect | undefined,
  description: string,
  line: number,
): boolean {
  const handler = m.onRecoverable;
  if (
    words <= m.traversalLeft ||
    handler === undefined ||
    !recovers(expected)
  ) {
    chargeWords(m, words);
    return true;
  }
  callRecoverable(handler, { description: TRAVERSAL_MSG, location: "capnp/arena.c++:153" });
  return readFault(m, expected, "BOUNDS", description, line);
}

/** The nesting check of C++ `readStructPointer` or `readListPointer`. */
function nestingLine(expected: "struct" | "list"): number {
  return expected === "struct" ? 2186 : 2277;
}

/** The nesting check of an AnyPointer target that is a struct or a list of more than bytes. False once reported. */
function anyNesting(m: Message, depth: number, target: "struct" | "list"): boolean {
  if (depth < 0 || depth < m.depthLimit) return true;
  return readFault(m, "any", "DEPTH", nestingLimitMessage(m.depthLimit - depth), nestingLine(target));
}

/**
 * The bounds check of a struct body of `words` words at `seg`/`start`, which
 * charges the words. False once a fault is reported.
 */
function structInBounds(
  m: Message,
  seg: number,
  start: number,
  words: number,
  expected: Expect | undefined,
): boolean {
  const line = expected === "copy" ? 800 : 2204;
  if (
    words > 0 &&
    (!wordInBounds(m, seg, start, expected, STRUCT_OOB, line) ||
      !wordInBounds(m, seg, start + words - 1, expected, STRUCT_OOB, line))
  ) {
    return false;
  }
  return chargeRead(m, words, expected, STRUCT_OOB, line);
}

/** `boundsWord` for a read that `readFault` may recover. */
function wordInBounds(
  m: Message,
  seg: number,
  word: number,
  expected: Expect | undefined,
  boundsDetail: string,
  line: number,
  segmentDetail = "",
): boolean {
  if (seg < 0 || seg >= m.segs.length || m.segs[seg]!.words === 0) {
    return readFault(m, expected, "SEGMENT", segmentDetail, 580);
  }
  if (word >= 0 && word < m.segs[seg]!.words) return true;
  return readFault(m, expected, "BOUNDS", boundsDetail, line);
}

function boundsWord(
  m: Message,
  seg: number,
  word: number,
  boundsDetail?: string,
  segmentDetail?: string,
): void {
  assertCapnp(seg >= 0 && seg < m.segs.length && m.segs[seg]!.words > 0, "SEGMENT", segmentDetail);
  // A negative word would read before the start of the segment.
  assertCapnp(word >= 0 && word < m.segs[seg]!.words, "BOUNDS", boundsDetail);
}

/**
 * `PointerReader::isNull`: a zero word is null. A far pointer is followed,
 * and a bad landing throws the same text as `followFars` / `getPointerType`.
 */
export function pointerFieldIsNull(m: Message, seg: number, word: number): boolean {
  const data = m.segs[seg]!.data;
  let lo = loOf(data, word);
  const hi = hiOf(data, word);
  if ((lo | hi) === 0) return true;
  if (kindOf(lo) === WireKind.Far) {
    const tseg = idOf(hi);
    const toff = padOf(lo);
    if (isDoubleFar(lo)) {
      boundsWord(m, tseg, toff, FAR_OOB, FAR_UNKNOWN);
      boundsWord(m, tseg, toff + 1, FAR_OOB, FAR_UNKNOWN);
      m.charge(2);
      const target = m.segs[tseg]!.data;
      const cseg = idOf(hiOf(target, toff));
      assertCapnp(
        cseg < m.segs.length && m.segs[cseg]!.words > 0,
        "SEGMENT",
        DOUBLE_FAR_UNKNOWN,
      );
      assertFarPad(kindOf(loOf(target, toff)));
      lo = loOf(target, toff + 1);
    } else {
      if (tseg >= m.segs.length || m.segs[tseg]!.words === 0) {
        throw new CapnpError("SEGMENT", FAR_UNKNOWN);
      }
      boundsWord(m, tseg, toff, FAR_OOB, FAR_UNKNOWN);
      m.charge(1);
      lo = loOf(m.segs[tseg]!.data, toff);
    }
    if (kindOf(lo) === WireKind.Far) {
      throw new CapnpError("KIND", "far pointer not followed?");
    }
  }
  if (kindOf(lo) === WireKind.Cap && lo !== 3) {
    throw new CapnpError("KIND", "expected ptr->isCapability(); unknown pointer type");
  }
  return false;
}

/**
 * Charge `words` against the traversal budget. Rejects a size that is not a
 * number or is negative before the budget changes.
 */
function chargeWords(m: Message, words: number): void {
  assertCapnp(words >= 0, "BOUNDS");
  m.charge(words);
}

/** Words that only `copyPointer` charges: amplified lists, list padding, far hops. */
function chargeCopyWords(m: Message, words: number): void {
  if (m.deferredCopyWords === null) chargeWords(m, words);
  else {
    m.deferredCopyWords += words;
    if (copyReadLog.reads !== null && words > 0) copyReadLog.reads.push(words);
  }
}

/** An object that `totalSize` charges and gives back, and `copyPointer` reads again. */
function recordCopyObject(refund: number, words: number): void {
  if (copyReadLog.reads !== null && words > 0) copyReadLog.reads.push(-refund, words);
}

/**
 * Word count for a primitive list body: ceil(count * stepBits / 64). Divides,
 * because `>>>` would wrap a large count into too small a charge.
 */
function primitiveListWords(count: number, stepBits: number): number {
  return Math.ceil((count * stepBits) / 64);
}

function resolvePtr(
  m: Message,
  seg: number,
  word: number,
  depth: number,
  pointerWords: number,
  expected?: Expect,
): Ptr {
  boundsWord(m, seg, word);
  // Child pointer words are already inside a charged struct or list. The root
  // word is charged twice, matching getRootInternal plus PointerReader::getRoot.
  for (let i = 0; i < pointerWords; i++) m.charge(1);
  return resolveWord(m, seg, word, depth, false, expected);
}

/** Capability pointers read at the end of a far or double-far hop. */
const farCapabilities = new WeakSet<Ptr>();

/**
 * Whether the far word `lo`/`hi` lands on a capability pointer, looked up
 * without charging the landing pad. C++ `copyPointer` follows a far pointer
 * and then checks the nesting limit only for a struct or a list.
 */
function farLandsOnCapability(m: Message, lo: number, hi: number): boolean {
  const target = m.segs[idOf(hi)];
  const toff = padOf(lo);
  if (target === undefined) return false;
  if (!isDoubleFar(lo)) return toff < target.words && loOf(target.data, toff) === WireKind.Cap;
  if (toff + 2 > target.words || kindOf(loOf(target.data, toff)) !== WireKind.Far) return false;
  const cseg = idOf(hiOf(target.data, toff));
  return cseg < m.segs.length && m.segs[cseg]!.words > 0 && loOf(target.data, toff + 1) === WireKind.Cap;
}

/** Resolve the pointer word at `seg`/`word`, which the caller has checked to be in the segment. */
function resolveWord(
  m: Message,
  seg: number,
  word: number,
  depth: number,
  fromFar: boolean,
  expected?: Expect,
): Ptr {
  const data = m.segs[seg]!.data;
  const lo = loOf(data, word);
  const hi = hiOf(data, word);
  // A far landing pad of all zeros is an empty struct. Null is only a direct zero word.
  if ((lo | hi) === 0 && !fromFar) return Ptr.nullPtr(m, seg, word, depth);

  const kind = kindOf(lo);
  // Null words return above, before the limit. A level is spent only for a
  // struct or list. Text and data stay at the caller's depth.
  // AnyPointer is typed after the landing is known, so a byte blob is not charged
  // before a far hop the way a struct or list read is.
  // A plain read of a capability does not consult the limit. A struct or list
  // read checks it before the kind, and the copy walk checks it too: a
  // capability at the limit is "Message is too deeply-nested."
  // `copyPointer` alone follows a far pointer before the check, and checks
  // only a struct or list.
  if (
    depth >= m.depthLimit &&
    expected !== "any" &&
    !(m.copyOnly && kind === WireKind.Far && !fromFar) &&
    !(m.copyOnly && expected === "copy" && kind !== WireKind.Struct && kind !== WireKind.List) &&
    (kind !== WireKind.Cap || expected === "copy" || expected === "struct" || expected === "list") &&
    !(expected === undefined && kind === WireKind.Far && !fromFar && farLandsOnCapability(m, lo, hi))
  ) {
    if (expected === "list" || expected === "struct") {
      readFault(m, expected, "DEPTH", nestingLimitMessage(m.depthLimit - depth), nestingLine(expected));
      return Ptr.nullPtr(m, seg, word, depth);
    }
    if (expected === "copy") {
      if (m.copyOnly) {
        readFault(m, expected, "DEPTH", nestingLimitMessage(m.depthLimit - depth), kind === WireKind.Struct ? 1979 : 2000);
      } else {
        readFault(m, expected, "DEPTH", nestingLimitMessage(m.depthLimit - depth, true), 786);
      }
      return Ptr.nullPtr(m, seg, word, depth);
    }
    enforceNesting(m, depth, expected);
  }
  if (kind === WireKind.Far) {
    // followFars is one hop. A second far word is a non-struct/non-list pointer.
    // totalSize reports a far landing that is itself far as an unexpected far.
    if (fromFar) {
      if (isTypedRead(expected)) return kindMismatch(m, seg, word, depth, expected, kind);
      if (expected === "copy") {
        readFault(m, expected, "KIND", "Unexpected FAR pointer.", 901);
        return Ptr.nullPtr(m, seg, word, depth);
      }
      throw new CapnpError("KIND", nonStructPointerMessage(kind));
    }
    const tseg = idOf(hi);
    const toff = padOf(lo);
    if (isDoubleFar(lo)) {
      // Far hops do not consume nesting depth. The landing object stays at `depth`.
      if (
        !wordInBounds(m, tseg, toff, expected, FAR_OOB, 587, FAR_UNKNOWN) ||
        !wordInBounds(m, tseg, toff + 1, expected, FAR_OOB, 587, FAR_UNKNOWN)
      ) {
        return Ptr.nullPtr(m, seg, word, depth);
      }
      if (!chargeRead(m, 2, expected, FAR_OOB, 587)) return Ptr.nullPtr(m, seg, word, depth);
      if (expected === "copy" && !m.copyOnly) chargeCopyWords(m, 2);
      const target = m.segs[tseg]!.data;
      const pad = loOf(target, toff);
      const cseg = idOf(hiOf(target, toff));
      const coff = padOf(pad);
      const tagLo = loOf(target, toff + 1);
      const tagHi = hiOf(target, toff + 1);
      const tagKind = kindOf(tagLo);
      // followFars checks the landing segment before the pad's kind.
      // ReaderArena::tryGetSegment treats an empty segment as absent.
      if (!(cseg < m.segs.length && m.segs[cseg]!.words > 0)) {
        readFault(m, expected, "SEGMENT", DOUBLE_FAR_UNKNOWN, 606);
        return Ptr.nullPtr(m, seg, word, depth);
      }
      // C++ checks kind == FAR and does not reject a landing pad with the double-far bit set.
      if (kindOf(pad) !== WireKind.Far) {
        readFault(m, expected, "KIND", farPadMessage(kindOf(pad)), 610);
        return Ptr.nullPtr(m, seg, word, depth);
      }
      if (m.copyOnly && depth >= m.depthLimit && (tagKind === WireKind.Struct || tagKind === WireKind.List)) {
        readFault(m, expected, "DEPTH", nestingLimitMessage(m.depthLimit - depth), tagKind === WireKind.Struct ? 1979 : 2000);
        return Ptr.nullPtr(m, seg, word, depth);
      }
      if (tagKind === WireKind.Struct) {
        // Kind is checked before the struct body, so a huge data section
        // still reports the list mismatch.
        if (expected === "text" || expected === "data" || expected === "list") {
          return kindMismatch(m, cseg, coff, depth, expected, WireKind.Struct);
        }
        if (expected === "any" && !anyNesting(m, depth, "struct")) return Ptr.nullPtr(m, seg, word, depth);
        const dwords = dwordsOf(tagHi);
        const pwords = pwordsOf(tagHi);
        if (!structInBounds(m, cseg, coff, dwords + pwords, expected)) {
          return Ptr.nullPtr(m, seg, word, depth);
        }
        if (copyReadLog.reads !== null && expected === "copy") {
          recordCopyObject(dwords + pwords, dwords + pwords);
        }
        return Ptr.struct(m, cseg, coff, dwords, pwords, depth);
      }
      if (tagKind === WireKind.List) {
        if (expected === "struct") {
          return kindMismatch(m, cseg, coff, depth, expected, WireKind.List);
        }
        if ((expected === "text" || expected === "data") && esizeOf(tagHi) !== ElemSize.Byte) {
          return bytesMismatch(m, cseg, coff, depth, expected);
        }
        if (expected === "any" && esizeOf(tagHi) !== ElemSize.Byte && !anyNesting(m, depth, "list")) {
          return Ptr.nullPtr(m, seg, word, depth);
        }
        return finishList(m, cseg, coff, tagHi, depth, expected);
      }
      // followFars leaves `ref` on the tag. A capability tag is a capability
      // pointer; the copy then fails with an empty cap table.
      if (tagKind === WireKind.Cap) {
        return readCapPointer(m, tseg, toff + 1, tagLo, tagHi, depth, expected, true);
      }
      // totalSize / copyPointer: a far tag after the double-far hop.
      if (expected === "copy") {
        readFault(m, expected, "KIND", "Unexpected FAR pointer.", 901);
        return Ptr.nullPtr(m, seg, word, depth);
      }
      if (isTypedRead(expected)) return kindMismatch(m, cseg, coff, depth, expected, tagKind);
      throw new CapnpError("KIND", nonStructPointerMessage(tagKind));
    }
    // tryGetSegment treats a missing or empty segment as absent.
    if (tseg >= m.segs.length || m.segs[tseg]!.words === 0) {
      readFault(m, expected, "SEGMENT", FAR_UNKNOWN, 580);
      return Ptr.nullPtr(m, seg, word, depth);
    }
    if (!wordInBounds(m, tseg, toff, expected, FAR_OOB, 587) || !chargeRead(m, 1, expected, FAR_OOB, 587)) {
      return Ptr.nullPtr(m, seg, word, depth);
    }
    if (expected === "copy" && !m.copyOnly) chargeCopyWords(m, 1);
    return resolveWord(m, tseg, toff, depth, true, expected);
  }

  if ((expected === "text" || expected === "data" || expected === "list") && kind !== WireKind.List) {
    return kindMismatch(m, seg, word, depth, expected, kind);
  }

  if (kind === WireKind.Struct) {
    if (expected === "any" && !anyNesting(m, depth, "struct")) return Ptr.nullPtr(m, seg, word, depth);
    const body = word + 1 + offsetOf(lo);
    const dwords = dwordsOf(hi);
    const pwords = pwordsOf(hi);
    if (!structInBounds(m, seg, body, dwords + pwords, expected)) return Ptr.nullPtr(m, seg, word, depth);
    if (copyReadLog.reads !== null && expected === "copy") {
      recordCopyObject(dwords + pwords, dwords + pwords);
    }
    return Ptr.struct(m, seg, body, dwords, pwords, depth);
  }

  if (kind === WireKind.List) {
    if (expected === "struct") {
      return kindMismatch(m, seg, word, depth, expected, WireKind.List);
    }
    if ((expected === "text" || expected === "data") && esizeOf(hi) !== ElemSize.Byte) {
      return bytesMismatch(m, seg, word, depth, expected);
    }
    if (expected === "any" && esizeOf(hi) !== ElemSize.Byte && !anyNesting(m, depth, "list")) {
      return Ptr.nullPtr(m, seg, word, depth);
    }
    return finishList(m, seg, word + 1 + offsetOf(lo), hi, depth, expected);
  }

  return readCapPointer(m, seg, word, lo, hi, depth, expected, fromFar);
}


/**
 * A wire capability pointer. Bits 2..31 must be zero; any other value is an
 * unknown pointer type. Struct, text, data, and list reads reject it.
 */
function readCapPointer(
  m: Message,
  seg: number,
  word: number,
  lo: number,
  hi: number,
  depth: number,
  expected: Expect | undefined,
  fromFar: boolean,
): Ptr {
  if (isTypedRead(expected)) return kindMismatch(m, seg, word, depth, expected, WireKind.Cap);
  if (lo !== WireKind.Cap) {
    readFault(m, expected, "KIND", "Unknown pointer type.", 909);
    return Ptr.nullPtr(m, seg, word, depth);
  }
  const p = Ptr.cap(m, seg, word, idOf(hi), depth);
  if (fromFar) farCapabilities.add(p);
  return p;
}

/**
 * Populate a list handle from the high half `hi` of its pointer. For composite
 * lists the pointer's count is the content word count (excluding tag); the tag
 * word holds element count and struct shape (encoding.html / capnp-fortran
 * fill_list). `expected` selects the read or the copy path of capnp-C++.
 */
function finishList(
  m: Message,
  seg: number,
  start: number,
  hi: number,
  depth: number,
  expected: Expect | undefined,
): Ptr {
  const esize = esizeOf(hi);
  const wireCount = countOf(hi);
  const boundsDetail = listDetail(expected, esize);
  const copy = expected === "copy";

  if (esize === ElemSize.Composite) {
    // contentWords = words after the tag.
    const contentWords = wireCount;
    if (copy) {
      // totalSize bounds-checks and charges the whole list, then rejects a
      // non-struct tag, then an overrun. It refunds the words a copy would
      // keep. copyPointer charges the whole list again, and each zero-sized
      // element.
      if (
        !wordInBounds(m, seg, start, expected, boundsDetail, 854) ||
        (contentWords > 0 && !wordInBounds(m, seg, start + contentWords, expected, boundsDetail, 854)) ||
        !chargeRead(m, contentWords + 1, expected, boundsDetail, 854)
      ) {
        return Ptr.nullPtr(m, seg, start, depth);
      }
      const data = m.segs[seg]!.data;
      const tagLo = loOf(data, start);
      if (kindOf(tagLo) !== WireKind.Struct) {
        readFault(
          m,
          expected,
          "KIND",
          `expected elementTag->kind() == WirePointer::STRUCT [${kindOf(tagLo)} == 0]; Don't know how to handle non-STRUCT inline composite.`,
          863,
        );
        return Ptr.nullPtr(m, seg, start, depth);
      }
      const tagHi = hiOf(data, start);
      const nelem = tagCountOf(tagLo);
      const dwords = dwordsOf(tagHi);
      const pwords = pwordsOf(tagHi);
      const step = dwords + pwords;
      // Below 2^46, so the product is exact.
      const actual = nelem * step;
      if (actual > contentWords) {
        readFault(
          m,
          expected,
          "BOUNDS",
          `expected actualSize <= wordCount [${actual} <= ${contentWords}]; Struct list pointer's elements overran size. ${OUT_OF_BOUNDS_DETAIL}`,
          870,
        );
        return Ptr.nullPtr(m, seg, start, depth);
      }
      if (m.copyOnly) {
        if (step === 0 && !chargeRead(m, nelem, expected, AMPLIFIED_COPY, 2033)) {
          return Ptr.nullPtr(m, seg, start, depth);
        }
      } else if (copyReadLog.reads === null) {
        chargeCopyWords(m, contentWords - actual + (step === 0 ? nelem : 0));
      } else {
        recordCopyObject(actual + 1, contentWords + 1);
        if (step === 0) chargeCopyWords(m, nelem);
      }
      return Ptr.list(m, seg, start + 1, esize, nelem, dwords, pwords, step, depth);
    }
    // Bounds before the traversal charge, as `checkObject` does.
    if (
      !wordInBounds(m, seg, start, expected, boundsDetail, 2302) ||
      (contentWords > 0 && !wordInBounds(m, seg, start + contentWords, expected, boundsDetail, 2302))
    ) {
      return Ptr.nullPtr(m, seg, start, depth);
    }
    if (!chargeRead(m, contentWords + 1, expected, boundsDetail, 2302)) return Ptr.nullPtr(m, seg, start, depth);
    const data = m.segs[seg]!.data;
    const tagLo = loOf(data, start);
    const tagHi = hiOf(data, start);
    if (kindOf(tagLo) !== WireKind.Struct) {
      readFault(
        m,
        expected,
        "KIND",
        `expected tag->kind() == WirePointer::STRUCT [${kindOf(tagLo)} == 0]; INLINE_COMPOSITE lists of non-STRUCT type are not supported.`,
        2310,
      );
      return Ptr.nullPtr(m, seg, start, depth);
    }
    const nelem = tagCountOf(tagLo);
    const dwords = dwordsOf(tagHi);
    const pwords = pwordsOf(tagHi);
    const step = dwords + pwords;
    // Below 2^46, so the product is exact.
    const actual = nelem * step;
    if (actual > contentWords) {
      readFault(
        m,
        expected,
        "BOUNDS",
        `expected upgradeBound<uint64_t>(size) * wordsPerElement <= wordCount [${actual} <= ${contentWords}]; INLINE_COMPOSITE list's elements overrun its word count.`,
        2318,
      );
      return Ptr.nullPtr(m, seg, start, depth);
    }
    // Zero-sized structs carry no words. The reader charges one word per
    // element so the count cannot outrun the traversal limit.
    if (step === 0 && !chargeRead(m, nelem, expected, AMPLIFIED_STRUCTS, 2326)) {
      return Ptr.nullPtr(m, seg, start, depth);
    }
    return Ptr.list(m, seg, start + 1, esize, nelem, dwords, pwords, step, depth);
  }

  if (esize === ElemSize.Void) {
    // The reader and copyPointer charge one word per void element so a huge
    // count cannot slip past the traversal limit. totalSize charges nothing.
    if (copy && m.copyOnly) {
      if (!chargeRead(m, wireCount, expected, AMPLIFIED_COPY, 2062)) return Ptr.nullPtr(m, seg, start, depth);
    } else if (copy) chargeCopyWords(m, wireCount);
    else if (!chargeRead(m, wireCount, expected, AMPLIFIED_VOID, 2399)) return Ptr.nullPtr(m, seg, start, depth);
    return Ptr.list(m, seg, start, esize, wireCount, 0, 0, 0, depth);
  }

  const words = primitiveListWords(wireCount, listStepBits(esize));
  if (words > 0) {
    const line = copy
      ? esize === ElemSize.Pointer
        ? 838
        : 827
      : expected === "text"
        ? 2474
        : expected === "data"
          ? 2534
          : 2390;
    if (
      (start < 0 && !readFault(m, expected, "BOUNDS", boundsDetail, line)) ||
      !wordInBounds(m, seg, start + words - 1, expected, boundsDetail, line)
    ) {
      return Ptr.nullPtr(m, seg, start, depth);
    }
    if (!chargeRead(m, words, expected, boundsDetail, line)) return Ptr.nullPtr(m, seg, start, depth);
    if (copy) recordCopyObject(words, words);
  }
  return Ptr.list(m, seg, start, esize, wireCount, 0, 0, 0, depth);
}

/**
 * The C++ `readListPointer` element-size check that `list` fails, with the
 * layout.c++ line of the check, or null when it passes.
 */
function listCompatFailure(
  list: Ptr,
  expectedBits: number,
  expectedPointers: number,
): { description: string; line: number } | null {
  if (list.esize === ElemSize.Composite) {
    if (expectedBits === 1 && expectedPointers === 0) {
      return {
        description:
          "Found struct list where bit list was expected; upgrading boolean lists to structs is no longer supported.",
        line: 2344,
      };
    }
    if (expectedBits > 0 && list.dwords <= 0) {
      return {
        description: kjExpected(
          "tag->structRef.dataSize.get() > ZERO * WORDS",
          "Schema mismatch: Expected a primitive list, but got a list of pointer-only structs.",
          `${list.dwords} > 0`,
        ),
        line: 2355,
      };
    }
    if (expectedPointers > list.pwords) {
      return {
        description: kjExpected(
          "tag->structRef.ptrCount.get() > ZERO * POINTERS",
          "Schema mismatch: Expected a pointer list, but got a list of data-only structs.",
          `${list.pwords} > 0`,
        ),
        line: 2363,
      };
    }
    return null;
  }

  if (list.esize === ElemSize.Bit && !(expectedBits === 1 && expectedPointers === 0)) {
    return {
      description:
        "Found bit list where struct list was expected; upgrading boolean lists to structs is no longer supported.",
      line: 2407,
    };
  }

  const dataBits = listDataBits(list.esize);
  const pointers = list.esize === ElemSize.Pointer ? 1 : 0;
  if (expectedBits > dataBits) {
    return {
      description: kjExpected(
        "expectedDataBitsPerElement <= dataSize",
        "Schema mismatch: Message contained list with incompatible element type.",
        `${expectedBits} <= ${dataBits}`,
      ),
      line: 2424,
    };
  }
  if (expectedPointers > pointers) {
    return {
      description: kjExpected(
        "expectedPointersPerElement <= pointerCount",
        "Schema mismatch: Message contained list with incompatible element type.",
        `${expectedPointers} <= ${pointers}`,
      ),
      line: 2428,
    };
  }
  return null;
}

/** Whether `list` passes the check of `listCompatFailure`. */
function listCompatOk(list: Ptr, expectedBits: number, expectedPointers: number): boolean {
  const esize = list.esize;
  if (esize === ElemSize.Composite) {
    return (
      !(expectedBits === 1 && expectedPointers === 0) &&
      (expectedBits === 0 || list.dwords > 0) &&
      expectedPointers <= list.pwords
    );
  }
  if (esize === ElemSize.Bit) return expectedBits === 1 && expectedPointers === 0;
  return expectedBits <= listDataBits(esize) && expectedPointers <= (esize === ElemSize.Pointer ? 1 : 0);
}

/** Whether `list` passes the element-size check. A failure is reported to `m` as SCHEMA. */
function listCompatible(m: Message, list: Ptr, expectedBits: number, expectedPointers: number): boolean {
  if (listCompatOk(list, expectedBits, expectedPointers)) return true;
  const failure = listCompatFailure(list, expectedBits, expectedPointers)!;
  m.recoverMismatch("SCHEMA", failure.description, failure.line);
  return false;
}

/**
 * Whether `p` can be read as a list of `elementSize` (an `ElemSize`). A null
 * pointer or one that is not a list passes. A failure is reported to `m`.
 */
function listOfSize(m: Message, p: Ptr, elementSize: number): boolean {
  if (p.kind !== PtrKind.List || p.esize === elementSize) return true;
  const pointers = elementSize === ElemSize.Pointer ? 1 : 0;
  return listCompatible(m, p, listDataBits(elementSize), pointers);
}

function assertElementSize(elementSize: number): void {
  assertCapnp(
    typeof elementSize === "number" && (elementSize & 7) === elementSize,
    "ARG",
    `element size ${String(elementSize)} is not an ElemSize`,
  );
}

/**
 * Byte list as Text. The list must be non-empty and end with NUL. With
 * `onRecoverable` set, a missing NUL is reported there and `dflt` is read.
 */
export function decodeWireText(list: Ptr, dflt = ""): string {
  if (list.kind !== PtrKind.List) {
    throw new CapnpError("KIND", nonListBlobMessage("text", resolvedWireKind(list)));
  }
  if (list.esize !== ElemSize.Byte) {
    throw new CapnpError("KIND", nonBytesBlobMessage("text"));
  }
  const s = list.msg.segs[list.seg]!;
  const start = list.word * WORD_BYTES;
  const count = list.count;
  const last = count === 0 ? 0 : s.data[start + count - 1]!;
  if (count === 0 || last !== 0) {
    list.msg.recoverMismatch("TEXT", textNotNulMessage(count, last), count === 0 ? 2480 : 2487);
    return dflt;
  }
  return decodeUtf8(s.data, start, start + count - 1);
}

/**
 * The bytes of a Text blob without its NUL, as a view of the segment.
 * The checks are those of `decodeWireText`; the bytes are not decoded, so
 * invalid UTF-8 comes back as it is on the wire.
 * @internal
 */
export function wireTextBytes(list: Ptr, dflt: Uint8Array = EMPTY_DATA): Uint8Array {
  if (list.kind !== PtrKind.List) {
    throw new CapnpError("KIND", nonListBlobMessage("text", resolvedWireKind(list)));
  }
  if (list.esize !== ElemSize.Byte) {
    throw new CapnpError("KIND", nonBytesBlobMessage("text"));
  }
  const s = list.msg.segs[list.seg]!;
  const start = list.word * WORD_BYTES;
  const count = list.count;
  const last = count === 0 ? 0 : s.data[start + count - 1]!;
  if (count === 0 || last !== 0) {
    list.msg.recoverMismatch("TEXT", textNotNulMessage(count, last), count === 0 ? 2480 : 2487);
    return dflt;
  }
  return s.data.subarray(start, start + count - 1);
}

/** A list that a struct reader holds on to, with the pointer word that led to it. */
interface KeptList {
  readonly index: number;
  lo: number;
  hi: number;
  list: Ptr;
  readonly next: KeptList | null;
}

/** Resolved object handle (struct or list). Never a far landing pad. */
export class Ptr {
  readonly msg: Message;
  readonly seg: number;
  readonly word: number;
  readonly kind: number;
  readonly dwords: number;
  readonly pwords: number;
  readonly esize: number;
  readonly count: number;
  readonly stepWords: number;
  readonly bodyByte: number;
  readonly dataBits: number;
  /**
   * Level at which this struct or list was entered (root = 0). Text and data
   * do not advance it. Child struct and list walks use depth + 1.
   */
  readonly depth: number;
  /** Lists read through this struct. */
  private kept: KeptList | null;
  /** A struct read of this list or capability was reported to `onRecoverable`. */
  private structMismatchReported = false;

  private constructor(
    msg: Message,
    seg: number,
    word: number,
    kind: number,
    dwords: number,
    pwords: number,
    esize: number,
    count: number,
    stepWords: number,
    bodyByte: number,
    dataBits: number,
    depth: number,
  ) {
    this.msg = msg;
    this.seg = seg;
    this.word = word;
    this.kind = kind;
    this.dwords = dwords;
    this.pwords = pwords;
    this.esize = esize;
    this.count = count;
    this.stepWords = stepWords;
    this.bodyByte = bodyByte;
    this.dataBits = dataBits;
    this.depth = depth;
    this.kept = null;
  }

  static nullPtr(msg: Message, seg: number, word: number, depth = 0): Ptr {
    return new Ptr(msg, seg, word, PtrKind.Null, 0, 0, 0, 0, 0, 0, 0, depth);
  }

  static struct(
    msg: Message,
    seg: number,
    word: number,
    dwords: number,
    pwords: number,
    depth = 0,
  ): Ptr {
    return new Ptr(msg, seg, word, PtrKind.Struct, dwords, pwords, 0, 0, 0, 0, 0, depth);
  }

  static list(
    msg: Message,
    seg: number,
    word: number,
    esize: number,
    count: number,
    dwords: number,
    pwords: number,
    stepWords: number,
    depth = 0,
  ): Ptr {
    return new Ptr(
      msg, seg, word, PtrKind.List, dwords, pwords, esize, count, stepWords, 0, 0, depth,
    );
  }

  static cap(
    msg: Message,
    seg: number,
    word: number,
    index: number,
    depth = 0,
  ): Ptr {
    return new Ptr(msg, seg, word, PtrKind.Cap, 0, 0, 0, index, 0, 0, 0, depth);
  }

  get isNull(): boolean {
    return this.kind === PtrKind.Null;
  }

  /**
   * True for a capability pointer read through a far or double-far pointer.
   * capnp-C++ `readCapabilityPointer` rejects such a pointer as a schema
   * mismatch, since a far pointer is not a capability pointer.
   */
  get isFarCapability(): boolean {
    return farCapabilities.has(this);
  }

  private dataBitCount(): number {
    if (this.dataBits !== 0) return this.dataBits;
    return this.dwords * 64;
  }

  /** Bytes of the segment that holds this object. */
  private bytes(): Uint8Array {
    return this.msg.segs[this.seg]!.data;
  }

  /**
   * True for a struct, false for a null pointer. A list or capability is
   * the struct mismatch capnp-C++ raises from `getAs<Struct>()`: it throws,
   * or with `onRecoverable` set it is reported once for this handle and the
   * handle reads as an empty struct.
   */
  private isStructData(): boolean {
    if (this.kind === PtrKind.Struct) return true;
    if (this.kind === PtrKind.Null || this.structMismatchReported) return false;
    const wire =
      this.kind === PtrKind.List ? WireKind.List : this.kind === PtrKind.Cap ? WireKind.Cap : WireKind.Struct;
    this.msg.recoverMismatch("KIND", nonStructPointerMessage(wire), 2198);
    this.structMismatchReported = true;
    return false;
  }

  /**
   * Byte in the segment of a field of `size` bytes, or -1 when this is a null
   * pointer or the data section does not hold the whole field.
   */
  private fieldAt(byteOffset: number, size: number): number {
    if (!this.isStructData()) return -1;
    if (!(byteOffset >= 0 && (byteOffset + size) * 8 <= this.dataBitCount())) return -1;
    return this.word * WORD_BYTES + this.bodyByte + byteOffset;
  }

  // Scalar data-section reads.
  //
  // Cap'n Proto stores each scalar as `wire = logical XOR default` so a zeroed
  // data section yields schema defaults without per-field writes. Pass the
  // field's schema default as `dflt` (codegen does this); omit when default is
  // zero. A null pointer and a read outside the struct return `dflt`. Float
  // defaults XOR the IEEE bit pattern; bool defaults XOR the bit.

  getU8(byteOffset: number, dflt = 0): number {
    const at = this.fieldAt(byteOffset, 1);
    return at < 0 ? dflt : (this.bytes()[at]! ^ dflt) & 0xff;
  }

  getU16(byteOffset: number, dflt = 0): number {
    const at = this.fieldAt(byteOffset, 2);
    return at < 0 ? dflt : (loadU16(this.bytes(), at) ^ dflt) & 0xffff;
  }

  getU32(byteOffset: number, dflt = 0): number {
    const at = this.fieldAt(byteOffset, 4);
    return at < 0 ? dflt : (loadU32(this.bytes(), at) ^ dflt) >>> 0;
  }

  getU64(byteOffset: number, dflt = 0n): bigint {
    const at = this.fieldAt(byteOffset, 8);
    if (at < 0) return dflt;
    const wire = loadU64(this.bytes(), at);
    return dflt === 0n ? wire : wire ^ dflt;
  }

  getF32(byteOffset: number, dflt = 0): number {
    const at = this.fieldAt(byteOffset, 4);
    return at < 0 ? dflt : bitsToF32(loadU32(this.bytes(), at) ^ f32ToBits(dflt));
  }

  getF64(byteOffset: number, dflt = 0): number {
    const at = this.fieldAt(byteOffset, 8);
    if (at < 0) return dflt;
    // -0 has a sign bit to undo, so it does not count as a zero default.
    if (Object.is(dflt, 0)) return loadF64(this.bytes(), at);
    return bitsToF64(loadU64(this.bytes(), at) ^ f64ToBits(dflt));
  }

  getBool(bitOffset: number, dflt = false): boolean {
    if (!this.isStructData()) return dflt;
    if (!(bitOffset >= 0 && bitOffset < this.dataBitCount())) return dflt;
    const at = this.word * WORD_BYTES + this.bodyByte + byteOfBit(bitOffset);
    return ((this.bytes()[at]! & (1 << (bitOffset % 8))) !== 0) !== dflt;
  }

  /**
   * Resolve struct pointer slot. Out-of-range → null.
   * `expected` checks the wire kind before the pointed-to object's bounds,
   * as capnp-C++ `readStructPointer` / `readTextPointer` do. `elementSize`
   * (an `ElemSize`) is the element size a list read expects. With
   * `onRecoverable` set, a pointer of the wrong kind or a list of another
   * element size is reported there and reads as null, which is the empty
   * default of a struct, list, text or data read.
   */
  getP(
    ptrIndex: number,
    expected?: "struct" | "text" | "data" | "copy" | "list" | "any",
    elementSize?: number,
  ): Ptr {
    if (elementSize !== undefined) assertElementSize(elementSize);
    // A null struct reads as empty: every pointer slot is null, and getters
    // then return the schema default. A list or capability still mismatches.
    if (!this.isStructData()) {
      return Ptr.nullPtr(this.msg, this.seg, 0, this.depth);
    }
    if (!(ptrIndex >= 0 && ptrIndex < this.pwords)) {
      return Ptr.nullPtr(this.msg, this.seg, 0, this.depth);
    }
    // Nesting budget continues from this handle — never restart at depthLimit.
    const p = resolvePtr(
      this.msg,
      this.seg,
      this.word + this.dwords + ptrIndex,
      this.childDepth(),
      0,
      expected,
    );
    if (elementSize === undefined || listOfSize(this.msg, p, elementSize)) return p;
    return Ptr.nullPtr(this.msg, this.seg, 0, this.depth);
  }

  /**
   * AnyPointer field. A byte blob spends nothing; a struct or list still does.
   * With `onRecoverable` set, a fault in the target is reported there and the
   * field reads as null.
   */
  getAnyPointer(index: number): Ptr {
    return this.getP(index, "any");
  }

  /**
   * `getAs<Text>`: null is empty and a byte list is the text. Another kind
   * is the C++ schema mismatch, which with `onRecoverable` set is reported
   * there and reads as empty.
   */
  asText(): string {
    const p = this.asKind("text");
    return p.kind === PtrKind.Null ? "" : decodeWireText(p);
  }

  /**
   * This resolved pointer read as C++ `getAs` reads it. A null, or an object
   * of the `expected` kind and element size, comes back as it is. Another
   * kind is the schema mismatch of `readStructPointer`, `readListPointer`,
   * `readTextPointer` or `readDataPointer`: it throws `KIND`, or with
   * `onRecoverable` set it is reported there and a null pointer comes back.
   * @internal
   */
  asKind(expected: "struct" | "list" | "text" | "data", elementSize?: number): Ptr {
    if (this.kind === PtrKind.Null) return this;
    if (expected === "struct") {
      if (this.kind === PtrKind.Struct) return this;
    } else if (this.kind === PtrKind.List) {
      if (expected === "list") {
        if (elementSize === undefined || listOfSize(this.msg, this, elementSize)) return this;
        return Ptr.nullPtr(this.msg, this.seg, 0, this.depth);
      }
      if (this.esize === ElemSize.Byte) return this;
      return bytesMismatch(this.msg, this.seg, 0, this.depth, expected);
    }
    return kindMismatch(this.msg, this.seg, 0, this.depth, expected, resolvedWireKind(this));
  }

  /**
   * C++ `readStructPointer`. A null whose default is also null, and a slot
   * past the pointer section, become unlimited before the nesting check.
   * An in-range null with a struct default spends one level, then the default
   * is read under this reader's limit.
   */
  readStructPointer(index: number, fallback: Ptr | null = null): Ptr {
    return this.readNested(index, "struct", fallback);
  }

  /**
   * C++ `readListPointer`, with the same null and out-of-range rules. This
   * reader holds on to the list, so a loop over the `...At` function of a
   * generated module follows the pointer and charges the words once.
   * `elementSize` (an `ElemSize`) is the element size the read expects. With
   * `onRecoverable` set, a pointer that is not a list or a list of another
   * element size is reported there and `fallback` is read instead.
   */
  readListPointer(index: number, fallback: Ptr | null = null, elementSize?: number): Ptr {
    if (elementSize !== undefined) {
      assertElementSize(elementSize);
      const list = this.readListPointer(index, fallback);
      if (listOfSize(this.msg, list, elementSize)) return list;
      // A default that fails the check is not read again, as in C++.
      if (list.msg !== this.msg) return Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);
      const dflt = this.finishDefault(fallback, this.depth < 0, "list");
      return dflt.kind === PtrKind.Null || listOfSize(this.msg, dflt, elementSize)
        ? dflt
        : Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);
    }
    const word = this.word + this.dwords + index;
    let entry = this.kept;
    while (entry !== null && entry.index !== index) entry = entry.next;
    // The slot of a message that is still being built can have a new pointer.
    if (
      entry !== null &&
      entry.lo === loOf(this.bytes(), word) &&
      entry.hi === hiOf(this.bytes(), word)
    ) {
      return entry.list;
    }
    const list = this.readNested(index, "list", fallback);
    // A default is in a message of its own, which has no traversal limit.
    if (list.kind !== PtrKind.List || list.msg !== this.msg) return list;
    const lo = loOf(this.bytes(), word);
    const hi = hiOf(this.bytes(), word);
    if (entry === null) {
      this.kept = { index, lo, hi, list, next: this.kept };
    } else {
      entry.lo = lo;
      entry.hi = hi;
      entry.list = list;
    }
    return list;
  }

  /**
   * Read `fallback` when this slot is null. The null is already at the depth
   * of the entry, which is how `getP` hands a missing pointer to a default.
   */
  adoptDefault(fallback: Ptr): Ptr {
    if (this.kind !== PtrKind.Null) return this;
    if (fallback.kind !== PtrKind.Struct && fallback.kind !== PtrKind.List) return fallback;
    if (this.depth < 0) return Ptr.viewed(fallback, OPEN_DEPTH);
    enforceNesting(this.msg, this.depth);
    return Ptr.viewed(fallback, this.depth, this.msg.depthLimit);
  }

  private childDepth(): number {
    return this.depth < 0 ? OPEN_DEPTH : this.depth + 1;
  }

  private readNested(index: number, expected: "struct" | "list", fallback: Ptr | null): Ptr {
    if (this.kind === PtrKind.Null) return this.finishDefault(fallback, true, expected);
    assertCapnp(this.kind === PtrKind.Struct, "KIND");
    if (index < 0 || index >= this.pwords) return this.finishDefault(fallback, true, expected);
    const wordIndex = this.word + this.dwords + index;
    boundsWord(this.msg, this.seg, wordIndex);
    const data = this.msg.segs[this.seg]!.data;
    if ((loOf(data, wordIndex) | hiOf(data, wordIndex)) === 0) {
      return this.finishDefault(fallback, this.depth < 0, expected);
    }
    const p = resolveWord(this.msg, this.seg, wordIndex, this.childDepth(), false, expected);
    // A non-zero word resolves to null only after a reported fault.
    if (p.kind === PtrKind.Null) return this.finishDefault(fallback, this.depth < 0, expected);
    return p;
  }

  /**
   * `open` is C++ nestingLimit 0x7fffffff, applied before the check. A struct
   * or list default past the nesting limit is reported as C++ reports it, and
   * reads as an empty struct or list once recovered.
   */
  private finishDefault(fallback: Ptr | null, open: boolean, expected?: "struct" | "list"): Ptr {
    if (fallback === null || (fallback.kind !== PtrKind.Struct && fallback.kind !== PtrKind.List)) {
      return Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);
    }
    if (open) return Ptr.viewed(fallback, OPEN_DEPTH);
    const depth = this.depth + 1;
    if (expected !== undefined && depth >= this.msg.depthLimit) {
      const description = nestingLimitMessage(this.msg.depthLimit - depth);
      readFault(this.msg, expected, "DEPTH", description, nestingLine(expected));
      return Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);
    }
    enforceNesting(this.msg, depth);
    return Ptr.viewed(fallback, depth, this.msg.depthLimit);
  }

  /** Share one message per default and limit. A different depth is a different pointer. */
  private static viewed(fallback: Ptr, depth: number, depthLimit = 0x7fffffff): Ptr {
    const limit = depth < 0 ? 0x7fffffff : depthLimit;
    let messages = defaultViewMessages.get(fallback.msg);
    if (!messages) {
      messages = new Map();
      defaultViewMessages.set(fallback.msg, messages);
    }
    let view = messages.get(limit);
    if (!view) {
      view = Message.fromSegments(
        fallback.msg.segs.map((s) => ({ data: s.data, words: s.words })),
        { depthLimit: limit, traversalWords: Number.POSITIVE_INFINITY },
      );
      messages.set(limit, view);
    }
    let ptrs = defaultViewPtrs.get(view);
    if (!ptrs) {
      ptrs = new Map();
      defaultViewPtrs.set(view, ptrs);
    }
    const key = `${depth}:${fallback.seg}:${fallback.word}:${fallback.kind}:${fallback.dwords}:${fallback.pwords}:${fallback.esize}:${fallback.count}`;
    const hit = ptrs.get(key);
    if (hit) return hit;
    const ptr = new Ptr(
      view,
      fallback.seg,
      fallback.word,
      fallback.kind,
      fallback.dwords,
      fallback.pwords,
      fallback.esize,
      fallback.count,
      fallback.stepWords,
      fallback.bodyByte,
      fallback.dataBits,
      depth,
    );
    ptrs.set(key, ptr);
    return ptr;
  }

  /**
   * Whether pointer slot `ptrIndex` is null, like C++ `PointerReader::isNull`.
   * The target object is not resolved or bounds-checked.
   */
  isNullP(ptrIndex: number): boolean {
    if (this.kind !== PtrKind.Struct) return true;
    return this.pointerTypeP(ptrIndex) === PtrKind.Null;
  }

  /**
   * The `PtrKind` of pointer slot `ptrIndex` of a struct, or of element
   * `ptrIndex` of a pointer list or a struct list read as List(AnyPointer),
   * like C++ `PointerReader::getPointerType`. Far pointers are followed, but
   * the target object is not resolved or bounds-checked.
   */
  pointerTypeP(ptrIndex: number): number {
    if (this.kind === PtrKind.List) {
      const i = this.elementIndex(ptrIndex);
      if (this.esize === ElemSize.Pointer) return pointerWordType(this.msg, this.seg, this.word + i);
      if (this.esize === ElemSize.Composite && this.pwords >= 1) {
        return pointerWordType(this.msg, this.seg, this.word + i * this.stepWords + this.dwords);
      }
      throw new CapnpError("KIND", "expected a pointer list");
    }
    if (this.kind !== PtrKind.Struct || !(ptrIndex >= 0 && ptrIndex < this.pwords)) return PtrKind.Null;
    return pointerWordType(this.msg, this.seg, this.word + this.dwords + ptrIndex);
  }

  /** Alias for getP (canonical / C-style naming). */
  getp(ptrIndex: number): Ptr {
    return this.getP(ptrIndex);
  }

  getText(ptrIndex: number, dflt = ""): string {
    const list = this.getP(ptrIndex, "text");
    if (list.kind === PtrKind.Null) return dflt;
    if (list.kind !== PtrKind.List) {
      throw new CapnpError("KIND", nonListBlobMessage("text", resolvedWireKind(list)));
    }
    if (list.esize !== ElemSize.Byte) {
      throw new CapnpError("KIND", nonBytesBlobMessage("text"));
    }
    return decodeWireText(list, dflt);
  }

  /**
   * Text field `ptrIndex` as the bytes on the wire, without the NUL, like the
   * bytes of a C++ `Text::Reader`. `getText` decodes the same bytes as UTF-8
   * and replaces invalid sequences with U+FFFD; this getter does not.
   * The result is a view of the segment.
   */
  getTextBytes(ptrIndex: number, dflt: Uint8Array = EMPTY_DATA): Uint8Array {
    const list = this.getP(ptrIndex, "text");
    if (list.kind === PtrKind.Null) return dflt;
    return wireTextBytes(list, dflt);
  }

  getData(ptrIndex: number, dflt: Uint8Array = EMPTY_DATA): Uint8Array {
    const list = this.getP(ptrIndex, "data");
    if (list.kind === PtrKind.Null) return dflt;
    if (list.kind !== PtrKind.List) {
      throw new CapnpError("KIND", nonListBlobMessage("data", resolvedWireKind(list)));
    }
    if (list.esize !== ElemSize.Byte) {
      throw new CapnpError("KIND", nonBytesBlobMessage("data"));
    }
    const s = list.msg.segs[list.seg]!;
    const start = list.word * WORD_BYTES;
    return s.data.subarray(start, start + list.count);
  }

  listLen(): number {
    if (this.kind !== PtrKind.List) return 0;
    return this.count;
  }

  listGetP(index: number, expected?: "struct" | "text" | "data" | "copy"): Ptr {
    assertCapnp(this.kind === PtrKind.List, "KIND");
    const i = this.elementIndex(index);
    if (this.esize === ElemSize.Pointer) {
      return resolvePtr(this.msg, this.seg, this.word + i, this.childDepth(), 0, expected);
    }
    if (this.esize === ElemSize.Composite) {
      const depth = this.elementDepth();
      if (depth === null) return Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);
      return Ptr.struct(
        this.msg,
        this.seg,
        this.word + i * this.stepWords,
        this.dwords,
        this.pwords,
        depth,
      );
    }
    throw new CapnpError("KIND");
  }

  /** The element that `index` is in, without the fraction of an index that has one. */
  private elementIndex(index: number): number {
    assertCapnp(index >= 0 && index < this.count, "BOUNDS");
    return Math.floor(index);
  }

  /**
   * Depth of a struct element. ListReader::getStructElement requires a
   * remaining nesting budget and hands the element one level less. Past the
   * limit it throws, or with `onRecoverable` set it reports the limit and
   * returns null, for which the caller reads an empty struct.
   */
  private elementDepth(): number | null {
    if (this.depth < 0) return this.depth;
    const depth = this.depth + 1;
    if (depth >= this.msg.depthLimit) {
      this.msg.recoverMismatch("DEPTH", nestingLimitMessage(this.msg.depthLimit - depth), 3165);
      return null;
    }
    return depth;
  }

  /**
   * C++ `getPointerElement`. The element pointer is read at the list's
   * remaining depth. A composite element's pointer is not a struct entry.
   */
  listGetPointerElement(
    index: number,
    expected?: "struct" | "text" | "data" | "copy" | "list" | "any",
    elementSize?: number,
  ): Ptr {
    if (elementSize !== undefined) {
      assertElementSize(elementSize);
      const p = this.listGetPointerElement(index, expected);
      return listOfSize(this.msg, p, elementSize) ? p : Ptr.nullPtr(this.msg, this.seg, 0, p.depth);
    }
    assertCapnp(this.kind === PtrKind.List, "KIND", "expected a list");
    const i = this.elementIndex(index);
    const depth = this.childDepth();
    if (this.esize === ElemSize.Composite) {
      assertCapnp(
        this.pwords >= 1,
        "KIND",
        "expected pointer list, got data-only struct list",
      );
      const wordIndex = this.word + i * this.stepWords + this.dwords;
      return resolvePtr(this.msg, this.seg, wordIndex, depth, 0, expected);
    }
    if (this.esize === ElemSize.Pointer) {
      return resolvePtr(this.msg, this.seg, this.word + i, depth, 0, expected);
    }
    throw new CapnpError("KIND", "expected a pointer list");
  }

  listGetp(index: number): Ptr {
    return this.listGetP(index);
  }

  /**
   * Element i as a struct (schema-evolution list upgrade / composite access).
   *
   * - Composite: real element struct.
   * - Primitive byte/two/four/eight: upgrade view — field @0 is the element;
   *   `dataBits` limits oversize reads so they yield defaults (no neighbour spill).
   * - Pointer list (e.g. List(Text)): upgrade to 0-data / 1-pointer struct.
   * - List(Void): zero-size struct view (encoding.html allows every esize but bit).
   * - List(Bool) / bit: refuse with KIND — encoding.html's only upgrade ban.
   *
   * Parity: encoding.html Void-vs-Bool upgrade rule; capnp-fortran upgrade views.
   */
  listGetStruct(index: number): Ptr {
    assertCapnp(this.kind === PtrKind.List, "KIND");
    const i = this.elementIndex(index);
    const depth = this.elementDepth();
    if (depth === null) return Ptr.nullPtr(this.msg, this.seg, 0, OPEN_DEPTH);

    if (this.esize === ElemSize.Composite) {
      return Ptr.struct(
        this.msg,
        this.seg,
        this.word + i * this.stepWords,
        this.dwords,
        this.pwords,
        depth,
      );
    }
    if (this.esize === ElemSize.Pointer) {
      // Upgrade: pointer list element is a 0-data / 1-pointer struct.
      return Ptr.struct(this.msg, this.seg, this.word + i, 0, 1, depth);
    }
    // encoding.html: "any element size (except C = 1, i.e. 1-bit) may be
    // decoded as a struct list". List(Void) upgrades to a zero-size struct.
    if (this.esize === ElemSize.Bit) {
      this.msg.recoverMismatch(
        "SCHEMA",
        "Found bit list where struct list was expected; upgrading boolean lists to structs is no longer supported.",
        2407,
      );
      return Ptr.nullPtr(this.msg, this.seg, 0, depth);
    }
    if (this.esize === ElemSize.Void) {
      return Ptr.struct(this.msg, this.seg, this.word, 0, 0, depth);
    }

    // Primitive data list → synthetic struct with field @0 = the element.
    const dataBits = listDataBits(this.esize);
    if (dataBits === 0) throw new CapnpError("KIND");
    const absByte = this.word * WORD_BYTES + i * (dataBits / 8);
    const word = Math.floor(absByte / WORD_BYTES);
    const bodyByte = absByte % WORD_BYTES;
    return new Ptr(
      this.msg, this.seg, word, PtrKind.Struct, 1, 0, 0, 0, 0, bodyByte, dataBits, depth,
    );
  }

  listGetText(index: number): string {
    assertCapnp(this.kind === PtrKind.List, "KIND");
    assertCapnp(index >= 0, "BOUNDS");
    // List(Text) is a pointer list. C++ rejects data lists and data-only structs.
    if (!this.checkListCompat(0, 1)) return "";
    const elem = this.listGetPointerElement(index, "text");
    if (elem.kind === PtrKind.Null) return "";
    if (elem.kind === PtrKind.List && elem.esize === ElemSize.Byte) return decodeWireText(elem);
    throw new CapnpError("KIND");
  }

  /** Element `index` of a `List(Text)` as the bytes on the wire, without the NUL. See `getTextBytes`. */
  listGetTextBytes(index: number): Uint8Array {
    assertCapnp(this.kind === PtrKind.List, "KIND");
    assertCapnp(index >= 0, "BOUNDS");
    if (!this.checkListCompat(0, 1)) return EMPTY_DATA;
    const elem = this.listGetPointerElement(index, "text");
    if (elem.kind === PtrKind.Null) return EMPTY_DATA;
    if (elem.kind === PtrKind.List && elem.esize === ElemSize.Byte) return wireTextBytes(elem);
    throw new CapnpError("KIND");
  }

  /**
   * C++ `readListPointer` element-size check, with its messages in 1.6.1.
   * `expectedBits` is 1 for Bool and 8/16/32/64 for data. `expectedPointers`
   * is 1 for a pointer list. Promotions and Bool-to-data reads throw SCHEMA.
   * A Bool reader may view a wider data list; the bool accessor then ignores step.
   */
  assertListCompat(expectedBits: number, expectedPointers: number): void {
    if (listCompatOk(this, expectedBits, expectedPointers)) return;
    throw new CapnpError("SCHEMA", listCompatFailure(this, expectedBits, expectedPointers)!.description);
  }

  /**
   * The check of `assertListCompat`. With `onRecoverable` set a mismatch is
   * reported there and the result is false, where capnp-C++ reads an empty
   * list. Without a handler it throws SCHEMA.
   * @internal
   */
  checkListCompat(expectedBits: number, expectedPointers: number): boolean {
    if (listCompatOk(this, expectedBits, expectedPointers)) return true;
    const failure = listCompatFailure(this, expectedBits, expectedPointers)!;
    this.msg.recoverMismatch("SCHEMA", failure.description, failure.line);
    return false;
  }

  /**
   * Byte in the segment of data element `index` for a reader that expects
   * `expectedBits`, or -1 past the end or when this is not a list. A wider
   * element is read from its low-order bytes, a struct element from its first
   * data word. A negative index is BOUNDS. A mismatched element size is SCHEMA
   * even past the end, or -1 once it is reported to `onRecoverable`.
   */
  private elementAt(index: number, expectedBits: number): number {
    if (this.kind !== PtrKind.List) return -1;
    assertCapnp(index >= 0, "BOUNDS");
    const esize = this.esize;
    // A data list of 2 << esize bits per element passes the check at once.
    const wideData = esize >= ElemSize.Byte && esize <= ElemSize.EightBytes && 2 << esize >= expectedBits;
    if (!wideData && !this.checkListCompat(expectedBits, 0)) return -1;
    if (index >= this.count) return -1;
    const step = esize === ElemSize.Composite ? this.stepWords * WORD_BYTES : (2 << esize) / 8;
    return this.word * WORD_BYTES + Math.floor(index) * step;
  }

  // The exact-size test must accept only calls that `elementAt` accepts, at the
  // same offset, so every other call reaches `elementAt` and keeps its errors.

  listGetU8(index: number, dflt = 0): number {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.Byte && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index
        : this.elementAt(index, 8);
    return at < 0 ? dflt : this.bytes()[at]!;
  }

  listGetU16(index: number, dflt = 0): number {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.TwoBytes && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index * 2
        : this.elementAt(index, 16);
    return at < 0 ? dflt : loadU16(this.bytes(), at);
  }

  listGetU32(index: number, dflt = 0): number {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.FourBytes && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index * 4
        : this.elementAt(index, 32);
    return at < 0 ? dflt : loadU32(this.bytes(), at);
  }

  listGetF32(index: number, dflt = 0): number {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.FourBytes && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index * 4
        : this.elementAt(index, 32);
    return at < 0 ? dflt : loadF32(this.bytes(), at);
  }

  // The 64-bit getters read through a cached DataView when all 8 bytes are in
  // the segment.

  listGetU64(index: number, dflt = 0n): bigint {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.EightBytes && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index * 8
        : this.elementAt(index, 64);
    if (at < 0) return dflt;
    const buf = this.bytes();
    if ((at >>> 0) === at && at + 8 <= buf.length) {
      const view = segDataView(this.msg, this.seg, buf);
      if (view !== null) return view.getBigUint64(at, true);
    }
    return loadU64(buf, at);
  }

  listGetF64(index: number, dflt = 0): number {
    const at =
      this.kind === PtrKind.List && this.esize === ElemSize.EightBytes && typeof index === "number" && (index >>> 0) === index && index < this.count
        ? this.word * WORD_BYTES + index * 8
        : this.elementAt(index, 64);
    if (at < 0) return dflt;
    const buf = this.bytes();
    if ((at >>> 0) === at && at + 8 <= buf.length) {
      const view = segDataView(this.msg, this.seg, buf);
      if (view !== null) return view.getFloat64(at, true);
    }
    return loadF64(buf, at);
  }

  listGetBool(index: number, dflt = false): boolean {
    if (this.kind === PtrKind.List && this.esize === ElemSize.Bit && typeof index === "number" && (index >>> 0) === index && index < this.count) {
      const at = this.word * WORD_BYTES + (index >>> 3);
      return (this.bytes()[at]! & (1 << (index & 7))) !== 0;
    }
    if (this.kind !== PtrKind.List) return dflt;
    assertCapnp(index >= 0, "BOUNDS");
    // Bool-from-data is allowed: expected width is 1 bit, so any wider data
    // list passes. Bool-to-data, void, pointer, and struct lists throw.
    if (!this.checkListCompat(1, 0)) return dflt;
    if (index >= this.count) return dflt;
    // C++ ListReader::getDataElement<bool> ignores step. The result is the
    // first `count` packed bits of the data area.
    const at = this.word * WORD_BYTES + byteOfBit(index);
    return (this.bytes()[at]! & (1 << (index % 8))) !== 0;
  }

  /**
   * Copy primitive elements into `dest` at `destIndex`. The element rules
   * match the per-element getter of the same width, including a SCHEMA
   * mismatch. A short destination copies what fits. Returns the count copied.
   * When the elements fit in the segment, each one is copied as bytes, so a
   * Float32 or Float64 NaN payload stays as it is on the wire. A little-endian
   * host copies a packed list in one call.
   */
  listCopyU8(dest: Uint8Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 8, 1, (buf, off) => buf[off]!);
  }

  listCopyU16(dest: Uint16Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 16, 2, loadU16);
  }

  listCopyU32(dest: Uint32Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 32, 4, loadU32);
  }

  listCopyF32(dest: Float32Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 32, 4, loadF32);
  }

  listCopyU64(dest: BigUint64Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 64, 8, loadU64);
  }

  listCopyF64(dest: Float64Array, destIndex = 0): number {
    return this.copyElements(dest, destIndex, 64, 8, loadF64);
  }

  /** Writes 1 or 0. Same bits as `listGetBool`, packed on the wire. */
  listCopyBool(dest: Uint8Array, destIndex = 0): number {
    if (this.kind !== PtrKind.List) return 0;
    assertCapnp(Number.isInteger(destIndex) && destIndex >= 0 && destIndex <= dest.length, "BOUNDS");
    if (!this.checkListCompat(1, 0)) return 0;
    const n = Math.min(this.count, dest.length - destIndex);
    const buf = this.bytes();
    const base = this.word * WORD_BYTES;
    for (let i = 0; i < n; i++) {
      const at = base + byteOfBit(i);
      dest[destIndex + i] = (buf[at]! & (1 << (i % 8))) !== 0 ? 1 : 0;
    }
    return n;
  }

  private copyElements(
    dest: ArrayBufferView & { readonly length: number },
    destIndex: number,
    expectedBits: number,
    width: number,
    load: (buf: Uint8Array, off: number) => number | bigint,
  ): number {
    if (this.kind !== PtrKind.List) return 0;
    assertCapnp(Number.isInteger(destIndex) && destIndex >= 0 && destIndex <= dest.length, "BOUNDS");
    if (!this.checkListCompat(expectedBits, 0)) return 0;
    const n = Math.min(this.count, dest.length - destIndex);
    if (n === 0) return 0;
    const buf = this.bytes();
    const step =
      this.esize === ElemSize.Composite ? this.stepWords * WORD_BYTES : listDataBits(this.esize) / 8;
    const at = this.word * WORD_BYTES;
    const bytes = n * width;
    const lastEnd = at + (n - 1) * step + width;
    // A JavaScript number has one NaN. Assigning through the typed array
    // would replace a wire payload with that canonical NaN.
    if (at >= 0 && step >= width && lastEnd <= buf.length) {
      const raw = new Uint8Array(dest.buffer, dest.byteOffset + destIndex * width, bytes);
      if (width === 1 || HOST_LE) {
        if (step === width) raw.set(buf.subarray(at, at + bytes));
        else {
          const dstOff = dest.byteOffset + destIndex * width;
          const align = width === 2 ? 2 : 4;
          const aligned =
            (width === 2 || width === 4 || width === 8) &&
            ((buf.byteOffset + at) & (align - 1)) === 0 &&
            (dstOff & (align - 1)) === 0 &&
            (step & (align - 1)) === 0;
          // One set() per element is slower than the number assignment it
          // replaces. An aligned word store keeps the same bytes.
          if (aligned && width === 2) {
            const src16 = new Uint16Array(buf.buffer, buf.byteOffset + at, (lastEnd - at) >> 1);
            const dst16 = new Uint16Array(dest.buffer, dstOff, n);
            const sStep = step >> 1;
            for (let i = 0; i < n; i++) dst16[i] = src16[i * sStep]!;
          } else if (aligned) {
            const src32 = new Uint32Array(buf.buffer, buf.byteOffset + at, (lastEnd - at) >> 2);
            const dst32 = new Uint32Array(dest.buffer, dstOff, bytes >> 2);
            const sStep = step >> 2;
            if (width === 8) {
              for (let i = 0; i < n; i++) {
                const s = i * sStep;
                const d = i << 1;
                dst32[d] = src32[s]!;
                dst32[d + 1] = src32[s + 1]!;
              }
            } else {
              for (let i = 0; i < n; i++) dst32[i] = src32[i * sStep]!;
            }
          } else {
            for (let i = 0; i < n; i++) {
              const srcAt = at + i * step;
              const dstAt = i * width;
              for (let b = 0; b < width; b++) raw[dstAt + b] = buf[srcAt + b]!;
            }
          }
        }
        return n;
      }
      for (let i = 0; i < n; i++) {
        const srcAt = at + i * step;
        const dstAt = i * width;
        for (let b = 0; b < width; b++) raw[dstAt + b] = buf[srcAt + width - 1 - b]!;
      }
      return n;
    }
    const out = dest as unknown as { [index: number]: number | bigint };
    for (let i = 0; i < n; i++) out[destIndex + i] = load(buf, at + i * step);
    return n;
  }
}

/** Alias for Ptr used by canonical / internal code. */
export { Ptr as CapnpPointer };
