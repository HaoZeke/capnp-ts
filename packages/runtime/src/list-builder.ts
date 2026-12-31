/**
 * Schema-free list builder, the counterpart of C++ `List<T>::Builder` that
 * generated code returns from `initX(n)` and the builder `getX()`.
 *
 * A `ListShape` gives the element size the schema expects. Opening an existing
 * list applies the checks of C++ `getWritableListPointer`, and a struct list
 * that is too small is upgraded as `getWritableStructListPointer` does.
 */

import { BuilderPointer, type MessageBuilder, type Orphan, StructBuilder } from "./builder.ts";
import { writeData, writeText, writeTextBytes } from "./blob.ts";
import { deepCopyPtrToSlot } from "./copy.ts";
import {
  loadF32,
  loadF64,
  loadI16,
  loadI32,
  loadI64,
  loadI8,
  loadU16,
  loadU32,
  loadU64,
  storeF32,
  storeF64,
  storeU16,
  storeU32,
  storeU64,
} from "./endian.ts";
import {
  CapnpError,
  ElemSize,
  PtrKind,
  WORD_BYTES,
  assertCapnp,
  assertDataBlobSize,
  assertListElementCount,
  listStepBits,
  primitiveBodySize,
} from "./kinds.ts";
import {
  allocCompositeAtSlot,
  assertWritableListKind,
  assertWritablePrimitiveListShape,
  assertWritableStructListShape,
  builderMessageView,
  upgradeStructListAt,
} from "./list-write.ts";
import { Ptr } from "./message.ts";
import { wpCompositeElementCount } from "./pointer.ts";
import { zeroObject } from "./zero-object.ts";

/** Element encoding of a list as the schema declares it. */
export interface ListShape {
  /** `ElemSize` of an element: `Composite` for structs, `Pointer` for Text, Data, lists and capabilities. */
  readonly esize: number;
  /** Data words of a struct element (`Composite` only). */
  readonly dwords?: number;
  /** Pointer words of a struct element (`Composite` only). */
  readonly pwords?: number;
  /** Shape of each inner list of a list of lists. */
  readonly element?: ListShape;
}

/** Data bits and pointers per element that `shape` expects, as C++ `ElementSize` gives them. */
function expectedBitsAndPointers(esize: number): [bits: number, pointers: number] {
  if (esize === ElemSize.Pointer) return [0, 1];
  return [listStepBits(esize), 0];
}

/** Mutable view of a list inside a `MessageBuilder`. */
export class ListBuilder {
  readonly builder: MessageBuilder;
  readonly shape: ListShape;
  readonly seg: number;
  /** Word of element 0 (after the tag of a composite list). */
  readonly word: number;
  /** `ElemSize` on the wire, which can be wider than `shape.esize` for a list opened for writing. */
  readonly esize: number;
  readonly count: number;
  /** Data words of each element of a composite list. */
  readonly elemDwords: number;
  /** Pointer words of each element of a composite list. */
  readonly elemPwords: number;

  private constructor(
    builder: MessageBuilder,
    shape: ListShape,
    seg: number,
    word: number,
    esize: number,
    count: number,
    elemDwords: number,
    elemPwords: number,
  ) {
    this.builder = builder;
    this.shape = shape;
    this.seg = seg;
    this.word = word;
    this.esize = esize;
    this.count = count;
    this.elemDwords = elemDwords;
    this.elemPwords = elemPwords;
  }

  /** Allocate a list of `count` elements in pointer field `ptrIndex`, as C++ `initX(count)`. */
  static init(sb: StructBuilder, ptrIndex: number, shape: ListShape, count: number): ListBuilder {
    return ListBuilder.initAt(sb.slot(ptrIndex), shape, count);
  }

  /**
   * Open pointer field `ptrIndex` for writing, as the C++ builder `getX()`.
   * A null field takes a copy of `dflt` when one is given, and is otherwise
   * an empty list that allocates nothing.
   */
  static open(sb: StructBuilder, ptrIndex: number, shape: ListShape, dflt: Ptr | null = null): ListBuilder {
    return ListBuilder.openAt(sb.slot(ptrIndex), shape, dflt);
  }

  /** `init` on any pointer slot of the builder. */
  static initAt(slot: BuilderPointer, shape: ListShape, count: number): ListBuilder {
    const builder = slot.builder;
    if (shape.esize === ElemSize.Composite) {
      const dw = shape.dwords ?? 0;
      const pw = shape.pwords ?? 0;
      const at = allocCompositeAtSlot(builder, slot, count, dw, pw);
      return new ListBuilder(builder, shape, at.seg, at.tag + 1, ElemSize.Composite, count, dw, pw);
    }
    assertListElementCount(count);
    zeroObject(builder, slot.seg, slot.word);
    const nwords =
      shape.esize === ElemSize.Pointer ? count : primitiveBodySize(count, listStepBits(shape.esize)).nwords;
    let seg: number;
    let word: number;
    if (nwords > 0) {
      ({ seg, word } = builder.allocWords(nwords));
      builder.segBytes(seg).fill(0, word * WORD_BYTES, (word + nwords) * WORD_BYTES);
    } else {
      ({ seg, word } = builder.emptyListTarget(slot.seg));
    }
    builder.writeListPtr(slot.seg, slot.word, seg, word, shape.esize, count);
    return new ListBuilder(builder, shape, seg, word, shape.esize, count, 0, 0);
  }

  /** `open` on any pointer slot of the builder. */
  static openAt(slot: BuilderPointer, shape: ListShape, dflt: Ptr | null = null): ListBuilder {
    const builder = slot.builder;
    let resolved = builder.resolveSlot(slot);
    if (resolved.isNull) {
      if (dflt === null || dflt.kind !== PtrKind.List) {
        return new ListBuilder(builder, shape, 0, 0, shape.esize, 0, shape.dwords ?? 0, shape.pwords ?? 0);
      }
      deepCopyPtrToSlot(builder, slot, dflt, 0);
      resolved = builder.resolveSlot(slot);
    }
    if (shape.esize === ElemSize.Composite) {
      const at = upgradeStructListAt(builder, slot, resolved, shape.dwords ?? 0, shape.pwords ?? 0);
      if (at !== null) {
        return new ListBuilder(builder, shape, at.seg, at.tag + 1, ElemSize.Composite, at.count, at.dwords, at.pwords);
      }
      return ListBuilder.composite(builder, shape, resolved);
    }
    assertWritableListKind(resolved, false);
    const [bits, pointers] = expectedBitsAndPointers(shape.esize);
    const isBool = shape.esize === ElemSize.Bit;
    if (resolved.esize === ElemSize.Composite) {
      const lb = ListBuilder.composite(builder, shape, resolved);
      assertWritableStructListShape(bits, pointers, isBool, lb.elemDwords, lb.elemPwords);
      return lb;
    }
    assertWritablePrimitiveListShape(bits, pointers, isBool, resolved.esize);
    return new ListBuilder(builder, shape, resolved.seg, resolved.word, resolved.esize, resolved.count, 0, 0);
  }

  private static composite(builder: MessageBuilder, shape: ListShape, resolved: Orphan): ListBuilder {
    const tag = builder.loadW(resolved.seg, resolved.word);
    return new ListBuilder(
      builder,
      shape,
      resolved.seg,
      resolved.word + 1,
      ElemSize.Composite,
      wpCompositeElementCount(tag),
      Number((tag >> 32n) & 0xffffn),
      Number((tag >> 48n) & 0xffffn),
    );
  }

  size(): number {
    return this.count;
  }

  get length(): number {
    return this.count;
  }

  /** A reader over this list in the words written so far. */
  asReader(): Ptr {
    const step = this.esize === ElemSize.Composite ? this.elemDwords + this.elemPwords : 0;
    return Ptr.list(
      builderMessageView(this.builder),
      this.seg,
      this.word,
      this.esize,
      this.count,
      this.elemDwords,
      this.elemPwords,
      step,
    );
  }

  private checkIndex(index: number): void {
    if (!(Number.isInteger(index) && index >= 0 && index < this.count)) {
      throw new CapnpError("BOUNDS", `list index ${index} out of bounds (size ${this.count})`);
    }
  }

  /** Byte offset in the segment of a `width`-byte value in element `index`. */
  private dataByte(index: number, width: number): number {
    this.checkIndex(index);
    if (this.esize === ElemSize.Composite) {
      assertCapnp(
        this.elemDwords * WORD_BYTES >= width,
        "SCHEMA",
        "Schema mismatch: Expected a primitive list, but got a list of pointer-only structs.",
      );
      return (this.word + index * (this.elemDwords + this.elemPwords)) * WORD_BYTES;
    }
    const stride = this.esize >= ElemSize.Byte && this.esize <= ElemSize.EightBytes ? listStepBits(this.esize) / 8 : 0;
    assertCapnp(
      stride >= width,
      "SCHEMA",
      "Schema mismatch: Message contained list with incompatible element type.",
    );
    return this.word * WORD_BYTES + index * stride;
  }

  /** Pointer word of element `index` (pointer 0 of a struct element). */
  private pointerSlot(index: number): BuilderPointer {
    this.checkIndex(index);
    if (this.esize === ElemSize.Composite) {
      assertCapnp(
        this.elemPwords >= 1,
        "SCHEMA",
        "Schema mismatch: Expected a pointer list, but got a list of data-only structs.",
      );
      const step = this.elemDwords + this.elemPwords;
      return new BuilderPointer(this.builder, this.seg, this.word + index * step + this.elemDwords);
    }
    assertCapnp(this.esize === ElemSize.Pointer, "KIND", "expected pointer list");
    return new BuilderPointer(this.builder, this.seg, this.word + index);
  }

  private bytes(): Uint8Array {
    return this.builder.segBytes(this.seg);
  }

  getBool(index: number): boolean {
    this.checkIndex(index);
    assertCapnp(this.esize === ElemSize.Bit, "SCHEMA", "Schema mismatch: Expected a bit list.");
    const byte = this.bytes()[this.word * WORD_BYTES + (index >>> 3)]!;
    return (byte & (1 << (index & 7))) !== 0;
  }

  setBool(index: number, value: boolean): void {
    this.checkIndex(index);
    assertCapnp(this.esize === ElemSize.Bit, "SCHEMA", "Schema mismatch: Expected a bit list.");
    const data = this.bytes();
    const at = this.word * WORD_BYTES + (index >>> 3);
    const mask = 1 << (index & 7);
    data[at] = value ? data[at]! | mask : data[at]! & ~mask;
  }

  getI8(index: number): number {
    return loadI8(this.bytes(), this.dataByte(index, 1));
  }

  getU8(index: number): number {
    return this.bytes()[this.dataByte(index, 1)]!;
  }

  setI8(index: number, value: number): void {
    this.bytes()[this.dataByte(index, 1)] = value & 0xff;
  }

  setU8(index: number, value: number): void {
    this.bytes()[this.dataByte(index, 1)] = value & 0xff;
  }

  getI16(index: number): number {
    return loadI16(this.bytes(), this.dataByte(index, 2));
  }

  getU16(index: number): number {
    return loadU16(this.bytes(), this.dataByte(index, 2));
  }

  setI16(index: number, value: number): void {
    storeU16(this.bytes(), this.dataByte(index, 2), value & 0xffff);
  }

  setU16(index: number, value: number): void {
    storeU16(this.bytes(), this.dataByte(index, 2), value & 0xffff);
  }

  getI32(index: number): number {
    return loadI32(this.bytes(), this.dataByte(index, 4));
  }

  getU32(index: number): number {
    return loadU32(this.bytes(), this.dataByte(index, 4));
  }

  setI32(index: number, value: number): void {
    storeU32(this.bytes(), this.dataByte(index, 4), value >>> 0);
  }

  setU32(index: number, value: number): void {
    storeU32(this.bytes(), this.dataByte(index, 4), value >>> 0);
  }

  getI64(index: number): bigint {
    return loadI64(this.bytes(), this.dataByte(index, 8));
  }

  getU64(index: number): bigint {
    return loadU64(this.bytes(), this.dataByte(index, 8));
  }

  setI64(index: number, value: bigint): void {
    storeU64(this.bytes(), this.dataByte(index, 8), BigInt.asUintN(64, value));
  }

  setU64(index: number, value: bigint): void {
    storeU64(this.bytes(), this.dataByte(index, 8), BigInt.asUintN(64, value));
  }

  getF32(index: number): number {
    return loadF32(this.bytes(), this.dataByte(index, 4));
  }

  setF32(index: number, value: number): void {
    storeF32(this.bytes(), this.dataByte(index, 4), value);
  }

  getF64(index: number): number {
    return loadF64(this.bytes(), this.dataByte(index, 8));
  }

  setF64(index: number, value: number): void {
    storeF64(this.bytes(), this.dataByte(index, 8), value);
  }

  /** Struct element `index` of a composite list. */
  getStruct(index: number): StructBuilder {
    this.checkIndex(index);
    assertCapnp(this.esize === ElemSize.Composite, "KIND", "expected a list of structs");
    const step = this.elemDwords + this.elemPwords;
    return new StructBuilder(this.builder, this.seg, this.word + index * step, this.elemDwords, this.elemPwords);
  }

  /** Text element `index`, decoded as UTF-8. */
  getText(index: number): string {
    this.pointerSlot(index);
    return this.asReader().listGetText(index);
  }

  /** Text element `index` as the bytes on the wire, without the NUL and not decoded. */
  getTextBytes(index: number): Uint8Array {
    this.pointerSlot(index);
    return this.asReader().listGetTextBytes(index);
  }

  setText(index: number, value: string): void {
    writeText(this.pointerSlot(index), value);
  }

  /** Store Text bytes exactly as given (they need not be UTF-8) plus the NUL. */
  setTextBytes(index: number, value: Uint8Array): void {
    writeTextBytes(this.pointerSlot(index), value);
  }

  /** Data element `index` as a view of the message bytes. */
  getData(index: number): Uint8Array {
    const resolved = this.builder.resolveSlot(this.pointerSlot(index));
    if (resolved.isNull) return new Uint8Array(0);
    assertCapnp(
      resolved.kind === PtrKind.List && resolved.esize === ElemSize.Byte,
      "KIND",
      "expected a Data element",
    );
    const start = resolved.word * WORD_BYTES;
    return this.builder.segBytes(resolved.seg).subarray(start, start + resolved.count);
  }

  setData(index: number, value: Uint8Array): void {
    writeData(this.pointerSlot(index), value);
  }

  /** Allocate `size` zero bytes as Data element `index` and return a view of them. */
  initData(index: number, size: number): Uint8Array {
    assertDataBlobSize(size, "integer overflow");
    writeData(this.pointerSlot(index), new Uint8Array(size));
    return this.getData(index);
  }

  /** Deep-copy `value` (a list, struct or capability reader) into pointer element `index`. */
  setPointer(index: number, value: Ptr): void {
    deepCopyPtrToSlot(this.builder, this.pointerSlot(index), value, 0);
  }

  /** Allocate inner list `index` of a list of lists with `count` elements. */
  initList(index: number, count: number): ListBuilder {
    return ListBuilder.initAt(this.pointerSlot(index), this.innerShape(), count);
  }

  /** Open inner list `index` of a list of lists for writing. */
  getList(index: number): ListBuilder {
    return ListBuilder.openAt(this.pointerSlot(index), this.innerShape());
  }

  private innerShape(): ListShape {
    const inner = this.shape.element;
    if (inner === undefined) throw new CapnpError("KIND", "not a list of lists");
    return inner;
  }

  /** Whether pointer element `index` is null. */
  isNull(index: number): boolean {
    const slot = this.pointerSlot(index);
    return this.builder.loadW(slot.seg, slot.word) === 0n;
  }

  /** Detach pointer element `index`, leaving it null. */
  disown(index: number): Orphan {
    return this.builder.disown(this.pointerSlot(index));
  }

  /** Link `orphan` into pointer element `index`. */
  adopt(index: number, orphan: Orphan): void {
    this.builder.adopt(this.pointerSlot(index), orphan);
  }
}
