/**
 * Check-once typed views over primitive lists.
 *
 * `listViewU32(list)` runs the element-size check and the segment bounds
 * check of the whole list once, then `get(i)` checks only the index and that
 * the message still holds the same segment buffer. Values equal the
 * per-element getter of the same width (`Ptr.listGetU32` and friends): a
 * composite list reads data word 0 of each element, a wider element reads its
 * low-order bytes, and a Bool view reads the first `length` packed bits.
 *
 * Differences from the per-element getters:
 * - A null pointer is an empty view. A struct or capability pointer throws the
 *   KIND error `getP(i, "list")` raises for it. With `onRecoverable` set on
 *   the message, that error and an element size mismatch are reported there
 *   and the view is empty, as the capnp-C++ list is.
 * - `get` has no default: any index other than an integer number in
 *   [0, length) throws BOUNDS before anything is read.
 * - A message whose segment entry, or that entry's `data`, was replaced after
 *   the view was made throws SEGMENT on `get` instead of returning a value
 *   from the old buffer. So does a buffer that was detached or shrunk,
 *   including a resizable buffer shrunk past the end of the segment's `data`.
 *   Writes to the same buffer are visible.
 * - Segment data that is not a `Uint8Array`, such as an `Int8Array`, throws
 *   SEGMENT when the view is made, because a typed array over its buffer
 *   would read other values than the getters.
 *
 * On a little-endian host a list whose start is aligned to the element width
 * and whose step is a multiple of it is read through a typed array over the
 * segment buffer. Otherwise bytes are assembled as the getters do, from a
 * `Uint8Array` over the list's own bytes. Each typed array covers only the
 * list, and reads 0 elements once its buffer is detached or shrunk past it.
 */

import { loadF32, loadF64, loadU16, loadU32, loadU64 } from "./endian.ts";
import { CapnpError, ElemSize, PtrKind, WORD_BYTES, WireKind, listStepBits } from "./kinds.ts";
import type { Message, Ptr, SegmentView } from "./message.ts";
import { HOST_LE, uint8ByteLength, uint8Bytes, type Uint8Bytes } from "./typed-array.ts";

export interface ListViewU8 {
  readonly length: number;
  get(index: number): number;
}

export interface ListViewU16 {
  readonly length: number;
  get(index: number): number;
}

export interface ListViewU32 {
  readonly length: number;
  get(index: number): number;
}

export interface ListViewF32 {
  readonly length: number;
  get(index: number): number;
}

export interface ListViewU64 {
  readonly length: number;
  get(index: number): bigint;
}

export interface ListViewF64 {
  readonly length: number;
  get(index: number): number;
}

export interface ListViewBool {
  readonly length: number;
  get(index: number): boolean;
}

/** Indices are checked with `index >>> 0`, so a view holds at most 2^32 - 1 elements. */
const MAX_VIEW_LENGTH = 0xffffffff;

/** Byte layout of a validated list. `end` is one past the last byte read. */
interface Layout {
  readonly msg: Message;
  readonly seg: number;
  readonly segRef: SegmentView;
  readonly data: Uint8Array;
  readonly buffer: Uint8Bytes["buffer"];
  readonly byteOffset: number;
  readonly start: number;
  readonly step: number;
  readonly count: number;
  readonly end: number;
}

/** The `readListPointer` KIND message that `getP(i, "list")` throws. */
function nonListMessage(wireKind: number): string {
  return (
    `expected ref->kind() == WirePointer::LIST [${wireKind} == 1]; ` +
    "Schema mismatch: Message contains non-list pointer where list pointer was expected."
  );
}

function badIndex(index: number, length: number): CapnpError {
  return new CapnpError("BOUNDS", `list view index ${String(index)} is not an integer in [0, ${length})`);
}

function staleSegment(seg: number): CapnpError {
  return new CapnpError("SEGMENT", `segment ${seg} was replaced, detached or shrunk after the list view was created`);
}

/**
 * Validates `list` for a reader of `bits` (1 for Bool) and returns where its
 * elements lie, or null for a null pointer and for a mismatch reported to
 * `onRecoverable`.
 */
function layoutOf(list: Ptr, bits: number): Layout | null {
  if (list.kind === PtrKind.Null) return null;
  if (list.kind !== PtrKind.List) {
    const wireKind = list.kind === PtrKind.Cap ? WireKind.Cap : WireKind.Struct;
    list.msg.recoverMismatch("KIND", nonListMessage(wireKind), 2289);
    return null;
  }
  if (!list.checkListCompat(bits, 0)) return null;

  const { msg, seg, word, count } = list;
  const segRef = msg.segs[seg];
  if (segRef === undefined) throw new CapnpError("SEGMENT", `list view segment ${seg} does not exist`);
  const data = segRef.data;
  const bytes = uint8Bytes(data);
  if (bytes === null) throw new CapnpError("SEGMENT", `list view segment ${seg} data is not a Uint8Array`);
  const { buffer, byteOffset } = bytes;
  // Bool reads packed bits from the start whatever the element size.
  const step =
    bits === 1
      ? 0
      : list.esize === ElemSize.Composite
        ? list.stepWords * WORD_BYTES
        : listStepBits(list.esize) / 8;
  if (
    !Number.isSafeInteger(word) ||
    word < 0 ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > MAX_VIEW_LENGTH ||
    !Number.isSafeInteger(step) ||
    step < 0
  ) {
    throw new CapnpError("BOUNDS", "list view has an invalid list position");
  }
  const start = word * WORD_BYTES;
  if (count === 0) return { msg, seg, segRef, data, buffer, byteOffset, start, step, count, end: start };
  const end = bits === 1 ? start + Math.ceil(count / 8) : start + (count - 1) * step + bits / 8;
  const limit = Math.min(segRef.words * WORD_BYTES, bytes.byteLength);
  if (!(end <= limit)) {
    throw new CapnpError(
      "BOUNDS",
      `list view elements end at byte ${end}, past the ${limit}-byte segment ${seg}`,
    );
  }
  return { msg, seg, segRef, data, buffer, byteOffset, start, step, count, end };
}

const PACKED = 0;
const STRIDED = 1;
const BYTES = 2;

/** Whether `width`-byte elements are packed or strided in a typed array, or must be read as bytes. */
function typedLayout(l: Layout, width: number): number {
  if (width > 1) {
    if (!HOST_LE || (l.byteOffset + l.start) % width !== 0 || l.step % width !== 0) return BYTES;
  }
  return l.step === width ? PACKED : STRIDED;
}

/** Elements a typed array must span so index `(count - 1) * stride` is inside it. */
function typedSpan(l: Layout, stride: number): number {
  return (l.count - 1) * stride + 1;
}

class EmptyView {
  readonly length = 0;

  get(index: number): never {
    throw badIndex(index, 0);
  }
}

/**
 * Fields every non-empty view checks on `get`. A subclass `get` rejects a bad
 * index before it reads, and throws `fail` when the segment entry, the
 * entry's buffer or the read itself is bad, so a stale value is never returned.
 * A typed array read of a detached or shrunk buffer gives undefined.
 *
 * Fields are `declare`d so the emitted ES2022 class does not define them as
 * undefined before the constructor assigns them.
 */
abstract class ViewBase {
  declare readonly length: number;
  protected declare readonly msg: Message;
  protected declare readonly seg: number;
  protected declare readonly segRef: SegmentView;
  protected declare readonly data: Uint8Array;

  constructor(l: Layout) {
    this.length = l.count;
    this.msg = l.msg;
    this.seg = l.seg;
    this.segRef = l.segRef;
    this.data = l.data;
  }

  protected fail(index: number): CapnpError {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) {
      return badIndex(index, this.length);
    }
    return staleSegment(this.seg);
  }
}

class U8Packed extends ViewBase implements ListViewU8 {
  private declare readonly arr: Uint8Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U8Strided extends ViewBase implements ListViewU8 {
  private declare readonly arr: Uint8Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step;
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U16Packed extends ViewBase implements ListViewU16 {
  private declare readonly arr: Uint16Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint16Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U16Strided extends ViewBase implements ListViewU16 {
  private declare readonly arr: Uint16Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step / 2;
    this.arr = new Uint16Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U16Bytes extends ViewBase implements ListViewU16 {
  private declare readonly arr: Uint8Array;
  private declare readonly step: number;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
    this.step = l.step;
  }

  get(index: number): number {
    if (
      typeof index !== "number" ||
      index >>> 0 !== index ||
      index >= this.length ||
      this.msg.segs[this.seg] !== this.segRef ||
      this.segRef.data !== this.data ||
      this.arr.length === 0
    ) {
      throw this.fail(index);
    }
    return loadU16(this.arr, index * this.step);
  }
}

class U32Packed extends ViewBase implements ListViewU32 {
  private declare readonly arr: Uint32Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint32Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U32Strided extends ViewBase implements ListViewU32 {
  private declare readonly arr: Uint32Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step / 4;
    this.arr = new Uint32Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U32Bytes extends ViewBase implements ListViewU32 {
  private declare readonly arr: Uint8Array;
  private declare readonly step: number;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
    this.step = l.step;
  }

  get(index: number): number {
    if (
      typeof index !== "number" ||
      index >>> 0 !== index ||
      index >= this.length ||
      this.msg.segs[this.seg] !== this.segRef ||
      this.segRef.data !== this.data ||
      this.arr.length === 0
    ) {
      throw this.fail(index);
    }
    return loadU32(this.arr, index * this.step);
  }
}

class F32Packed extends ViewBase implements ListViewF32 {
  private declare readonly arr: Float32Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Float32Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class F32Strided extends ViewBase implements ListViewF32 {
  private declare readonly arr: Float32Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step / 4;
    this.arr = new Float32Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class F32Bytes extends ViewBase implements ListViewF32 {
  private declare readonly arr: Uint8Array;
  private declare readonly step: number;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
    this.step = l.step;
  }

  get(index: number): number {
    if (
      typeof index !== "number" ||
      index >>> 0 !== index ||
      index >= this.length ||
      this.msg.segs[this.seg] !== this.segRef ||
      this.segRef.data !== this.data ||
      this.arr.length === 0
    ) {
      throw this.fail(index);
    }
    return loadF32(this.arr, index * this.step);
  }
}

class U64Packed extends ViewBase implements ListViewU64 {
  private declare readonly arr: BigUint64Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new BigUint64Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): bigint {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U64Strided extends ViewBase implements ListViewU64 {
  private declare readonly arr: BigUint64Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step / 8;
    this.arr = new BigUint64Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): bigint {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class U64Bytes extends ViewBase implements ListViewU64 {
  private declare readonly arr: Uint8Array;
  private declare readonly step: number;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
    this.step = l.step;
  }

  get(index: number): bigint {
    if (
      typeof index !== "number" ||
      index >>> 0 !== index ||
      index >= this.length ||
      this.msg.segs[this.seg] !== this.segRef ||
      this.segRef.data !== this.data ||
      this.arr.length === 0
    ) {
      throw this.fail(index);
    }
    return loadU64(this.arr, index * this.step);
  }
}

class F64Packed extends ViewBase implements ListViewF64 {
  private declare readonly arr: Float64Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Float64Array(l.buffer, l.byteOffset + l.start, l.count);
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index) throw this.fail(index);
    const v = this.arr[index];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class F64Strided extends ViewBase implements ListViewF64 {
  private declare readonly arr: Float64Array;
  private declare readonly stride: number;

  constructor(l: Layout) {
    super(l);
    this.stride = l.step / 8;
    this.arr = new Float64Array(l.buffer, l.byteOffset + l.start, typedSpan(l, this.stride));
  }

  get(index: number): number {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const v = this.arr[index * this.stride];
    if (v === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return v;
  }
}

class F64Bytes extends ViewBase implements ListViewF64 {
  private declare readonly arr: Uint8Array;
  private declare readonly step: number;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
    this.step = l.step;
  }

  get(index: number): number {
    if (
      typeof index !== "number" ||
      index >>> 0 !== index ||
      index >= this.length ||
      this.msg.segs[this.seg] !== this.segRef ||
      this.segRef.data !== this.data ||
      this.arr.length === 0
    ) {
      throw this.fail(index);
    }
    return loadF64(this.arr, index * this.step);
  }
}

class BoolView extends ViewBase implements ListViewBool {
  private declare readonly arr: Uint8Array;

  constructor(l: Layout) {
    super(l);
    this.arr = new Uint8Array(l.buffer, l.byteOffset + l.start, l.end - l.start);
  }

  get(index: number): boolean {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) throw this.fail(index);
    const b = this.arr[index >>> 3];
    if (b === undefined || this.msg.segs[this.seg] !== this.segRef || this.segRef.data !== this.data) {
      throw this.fail(index);
    }
    return (b & (1 << (index & 7))) !== 0;
  }
}

/**
 * A view over a resizable buffer. The segment's `data` can lie past the end of
 * a shrunk buffer while the view's narrower typed array still fits, so each
 * `get` also checks the live byte length of `data`.
 */
class ResizableView<T> {
  declare readonly length: number;
  private declare readonly inner: { get(index: number): T };
  private declare readonly data: Uint8Array;
  private declare readonly seg: number;
  private declare readonly end: number;

  constructor(inner: { get(index: number): T }, l: Layout) {
    this.length = l.count;
    this.inner = inner;
    this.data = l.data;
    this.seg = l.seg;
    this.end = l.end;
  }

  get(index: number): T {
    if (typeof index !== "number" || index >>> 0 !== index || index >= this.length) {
      throw badIndex(index, this.length);
    }
    if (uint8ByteLength(this.data) < this.end) throw staleSegment(this.seg);
    return this.inner.get(index);
  }
}

interface View<T> {
  readonly length: number;
  get(index: number): T;
}

function guarded<T>(view: View<T>, l: Layout): View<T> {
  return l.buffer.resizable === true ? new ResizableView(view, l) : view;
}

/** UInt8 elements of `list`. Same checks and values as `listGetU8`, done once. */
export function listViewU8(list: Ptr): ListViewU8 {
  const l = layoutOf(list, 8);
  if (l === null || l.count === 0) return new EmptyView();
  return guarded(typedLayout(l, 1) === PACKED ? new U8Packed(l) : new U8Strided(l), l);
}

/** UInt16 elements of `list`. Same checks and values as `listGetU16`, done once. */
export function listViewU16(list: Ptr): ListViewU16 {
  const l = layoutOf(list, 16);
  if (l === null || l.count === 0) return new EmptyView();
  const t = typedLayout(l, 2);
  return guarded(t === PACKED ? new U16Packed(l) : t === STRIDED ? new U16Strided(l) : new U16Bytes(l), l);
}

/** UInt32 elements of `list`. Same checks and values as `listGetU32`, done once. */
export function listViewU32(list: Ptr): ListViewU32 {
  const l = layoutOf(list, 32);
  if (l === null || l.count === 0) return new EmptyView();
  const t = typedLayout(l, 4);
  return guarded(t === PACKED ? new U32Packed(l) : t === STRIDED ? new U32Strided(l) : new U32Bytes(l), l);
}

/** Float32 elements of `list`. Same checks and values as `listGetF32`, done once. */
export function listViewF32(list: Ptr): ListViewF32 {
  const l = layoutOf(list, 32);
  if (l === null || l.count === 0) return new EmptyView();
  const t = typedLayout(l, 4);
  return guarded(t === PACKED ? new F32Packed(l) : t === STRIDED ? new F32Strided(l) : new F32Bytes(l), l);
}

/** UInt64 elements of `list` as bigint. Same checks and values as `listGetU64`, done once. */
export function listViewU64(list: Ptr): ListViewU64 {
  const l = layoutOf(list, 64);
  if (l === null || l.count === 0) return new EmptyView();
  const t = typedLayout(l, 8);
  return guarded(t === PACKED ? new U64Packed(l) : t === STRIDED ? new U64Strided(l) : new U64Bytes(l), l);
}

/** Float64 elements of `list`. Same checks and values as `listGetF64`, done once. */
export function listViewF64(list: Ptr): ListViewF64 {
  const l = layoutOf(list, 64);
  if (l === null || l.count === 0) return new EmptyView();
  const t = typedLayout(l, 8);
  return guarded(t === PACKED ? new F64Packed(l) : t === STRIDED ? new F64Strided(l) : new F64Bytes(l), l);
}

/** Bool elements of `list`. Same checks and values as `listGetBool`, done once. */
export function listViewBool(list: Ptr): ListViewBool {
  const l = layoutOf(list, 1);
  return l === null || l.count === 0 ? new EmptyView() : guarded(new BoolView(l), l);
}
