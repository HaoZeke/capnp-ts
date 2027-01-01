/**
 * Typed readers that generated getters return, as C++ generated getters
 * return `List<T>::Reader`, `AnyPointer::Reader` and `Capability::Client`.
 */

import { hiOf, loOf } from "./halves.ts";
import { CapnpError, ElemSize, PtrKind, WireKind, assertCapnp } from "./kinds.ts";
import { type Message, type Ptr, decodeWireText, wireTextBytes } from "./message.ts";
import { type MessageSize, targetSize } from "./size.ts";

const EMPTY_BYTES = new Uint8Array(0);

/**
 * A list opened once with its element size, like C++ `List<T>::Reader`.
 * `get(index)` reads element `index` with the element reader the generated
 * code passes, so a loop over one reader follows the list pointer once.
 */
export class ListReader<T> {
  /** The opened list. A null pointer is an empty list. */
  readonly list: Ptr;
  private readonly at: (list: Ptr, index: number) => T;

  constructor(list: Ptr, at: (list: Ptr, index: number) => T) {
    this.list = list;
    this.at = at;
  }

  get length(): number {
    return this.list.listLen();
  }

  size(): number {
    return this.list.listLen();
  }

  /** Element `index`. An index outside [0, length) throws BOUNDS. */
  get(index: number): T {
    assertCapnp(index >= 0 && index < this.list.listLen(), "BOUNDS");
    return this.at(this.list, index);
  }

  *[Symbol.iterator](): IterableIterator<T> {
    const n = this.list.listLen();
    for (let i = 0; i < n; i++) yield this.at(this.list, i);
  }
}

/**
 * An AnyPointer field or `List(AnyPointer)` element, like C++
 * `AnyPointer::Reader`. Making it reads nothing. `getPointerType` and
 * `isNull` follow far pointers without reading the target, and each `getAs`
 * method reads the target as C++ `getAs<T>()` does, with the checks of that
 * kind of read: a struct or list read checks the nesting limit, so a byte
 * list past the limit opens as Text or Data but not as `List(UInt8)`.
 */
export class AnyPointerReader {
  /** The struct whose pointer field this is, or the pointer list it is an element of. */
  readonly parent: Ptr;
  readonly index: number;

  constructor(parent: Ptr, index: number) {
    this.parent = parent;
    this.index = index;
  }

  /** The `PtrKind` of the pointer, like C++ `getPointerType()`. */
  getPointerType(): number {
    return this.parent.pointerTypeP(this.index);
  }

  isNull(): boolean {
    return this.getPointerType() === PtrKind.Null;
  }

  /** The pointer, followed as the AnyPointer getter of a generated module follows it. */
  get(): Ptr {
    return this.read("any");
  }

  /** The target as a struct, like C++ `getAs<T>()` for a struct type `T`. */
  getAsStruct(): Ptr {
    return this.read("struct");
  }

  /**
   * The target as a list, like C++ `getAs<List<T>>()`. `elementSize` (an
   * `ElemSize`) is the element size of `T`; a list of another size is a
   * schema mismatch unless C++ accepts it.
   */
  getAsList(elementSize?: number): Ptr {
    return this.read("list", elementSize);
  }

  /** The target as Text, like C++ `getAs<Text>()`, decoded as UTF-8. */
  getAsText(): string {
    const p = this.read("text");
    return p.kind === PtrKind.Null ? "" : decodeWireText(p);
  }

  /** The bytes of the target read as Text, without the NUL and not decoded. */
  getAsTextBytes(): Uint8Array {
    const p = this.read("text");
    return p.kind === PtrKind.Null ? EMPTY_BYTES : wireTextBytes(p);
  }

  /** The target as Data, like C++ `getAs<Data>()`, as a view of the segment. */
  getAsData(): Uint8Array {
    const p = this.read("data");
    if (p.kind === PtrKind.Null) return EMPTY_BYTES;
    if (p.kind !== PtrKind.List || p.esize !== ElemSize.Byte) throw new CapnpError("KIND");
    const start = p.word * 8;
    return p.msg.segs[p.seg]!.data.subarray(start, start + p.count);
  }

  /** The size of the target, like C++ `targetSize()`. */
  targetSize(): MessageSize {
    return targetSize(this.parent, this.index);
  }

  private read(expected: "any" | "struct" | "list" | "text" | "data", elementSize?: number): Ptr {
    const parent = this.parent;
    return parent.kind === PtrKind.List
      ? parent.listGetPointerElement(this.index, expected, elementSize)
      : parent.getP(this.index, expected, elementSize);
  }
}

/**
 * A capability read from a message as C++ `readCapabilityPointer` reads it.
 * `index` is the entry of the message's cap table, or null. A null pointer
 * has a null `index` and a null `broken`. A pointer that C++ reads as a broken
 * capability once the error is reported has a null `index` and the error in
 * `broken`.
 */
export class CapabilityReader {
  readonly index: number | null;
  readonly broken: string | null;

  constructor(index: number | null, broken: string | null = null) {
    this.index = index;
    this.broken = broken;
  }

  get isNull(): boolean {
    return this.index === null && this.broken === null;
  }
}

const NULL_CAPABILITY = new CapabilityReader(null);
const NOT_A_CAPABILITY =
  "Schema mismatch: Message contains non-capability pointer where capability pointer was expected.";
const INVALID_CAPABILITY = "Message contains invalid capability pointer.";

/**
 * Pointer field `index` of the struct `parent`, or element `index` of the
 * pointer list `parent` (pointer 0 of an element of a struct list), read as
 * C++ `readCapabilityPointer` reads it. The pointer word is not followed, so a
 * far pointer is not a capability. A word that is not a capability, or a
 * capability that the cap table does not hold, throws KIND; with
 * `Message.onRecoverable` set it is reported there and reads as a broken
 * capability. A message with no cap table at all keeps the index in a strict
 * read, as the dynamic API does.
 */
export function readCapability(parent: Ptr, index: number): CapabilityReader {
  if (parent.kind === PtrKind.List) {
    assertCapnp(index >= 0 && index < parent.count, "BOUNDS");
    const i = Math.floor(index);
    if (parent.esize === ElemSize.Pointer) return capabilityWord(parent.msg, parent.seg, parent.word + i);
    if (parent.esize === ElemSize.Composite) {
      assertCapnp(parent.pwords >= 1, "KIND", "expected pointer list, got data-only struct list");
      return capabilityWord(parent.msg, parent.seg, parent.word + i * parent.stepWords + parent.dwords);
    }
    throw new CapnpError("KIND", "expected a pointer list");
  }
  if (parent.kind !== PtrKind.Struct || !(index >= 0 && index < parent.pwords)) return NULL_CAPABILITY;
  return capabilityWord(parent.msg, parent.seg, parent.word + parent.dwords + index);
}

/** `capabilityIndexWord` results below 0. @internal */
export const CAP_WORD_NULL = -1;
/** @internal */
export const CAP_WORD_NOT_A_CAPABILITY = -2;
/** @internal */
export const CAP_WORD_INVALID = -3;

/**
 * `readCapability` for the pointer word at `seg`/`word`, as the cap index or
 * one of the `CAP_WORD_*` codes, so a caller that builds its own client does
 * not allocate a `CapabilityReader`. @internal
 */
export function capabilityIndexWord(m: Message, seg: number, word: number): number {
  const data = m.segs[seg]!.data;
  const lo = loOf(data, word);
  const hi = hiOf(data, word);
  if ((lo | hi) === 0) return CAP_WORD_NULL;
  if (lo !== WireKind.Cap) {
    m.recover(NOT_A_CAPABILITY, "capnp/layout.c++:2234");
    return CAP_WORD_NOT_A_CAPABILITY;
  }
  const capIndex = hi >>> 0;
  const slots = m.capSlots;
  // A strict read of a message with no cap table keeps the index, which
  // TextCodec and other readers of `fromFlat` messages use.
  const missing =
    slots === null
      ? m.onRecoverable !== undefined
      : capIndex >= slots.length || slots[capIndex] == null;
  if (missing) {
    m.recover(INVALID_CAPABILITY, "capnp/layout.c++:2244");
    return CAP_WORD_INVALID;
  }
  return capIndex;
}

/** `readCapability` for the pointer word at `seg`/`word`. @internal */
export function capabilityWord(m: Message, seg: number, word: number): CapabilityReader {
  const index = capabilityIndexWord(m, seg, word);
  if (index >= 0) return new CapabilityReader(index);
  if (index === CAP_WORD_NULL) return NULL_CAPABILITY;
  return new CapabilityReader(null, index === CAP_WORD_NOT_A_CAPABILITY ? NOT_A_CAPABILITY : INVALID_CAPABILITY);
}
