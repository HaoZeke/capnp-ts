/**
 * Schema-evolution list upgrade/downgrade views.
 *
 * Cap'n Proto allows a writer and a reader to disagree on whether a list is a
 * primitive list or a list of structs that only use field `@0` (encoding.html
 * "Interpreting pointers differently"). Supported shapes:
 *
 * | Writer encoded               | Reader asks for                 | API |
 * |------------------------------|---------------------------------|-----|
 * | List(UInt8/16/32/64)         | List(Struct) scalar @0          | listGetStruct + getU* |
 * | List(pointer) e.g. List(Text)| List(Struct) pointer @0        | listGetStruct + getText/getP |
 * | List(Struct) data word 0     | List(UInt*) field @0            | listGetU8/U16/U32/U64/F32/F64 |
 * | List(Struct) pointer 0       | List(Text) / pointer list       | listGetText |
 * | List(UInt64/32/16/8)         | List(UInt32/16/8) field @0      | listGetU* low-byte demotion |
 *
 * Upgrade views limit `dataBits` to the element width so oversize field reads
 * return the caller default and never spill into the next element.
 *
 * encoding.html Void vs Bool (the only special-case pair in the list-upgrade
 * rule):
 * - Any element size **except** bit (C=1) may be decoded as a struct list.
 * - List(Void) (C=0) **does** upgrade: zero-size struct view (no data, no ptrs).
 * - List(Bool) (C=1 bit) **does not** upgrade: listGetStruct throws KIND.
 *
 * Primitive list getters follow C++ ListReader::getList (capnp 1.6.1):
 * a wider element type than the wire (a promotion) and a Bool list read as
 * data both throw SCHEMA. Demotions read the low-order bytes. A non-bit data
 * list may be read as Bool; that accessor uses the first `count` packed bits
 * and ignores the element step. Struct-field reads on an upgraded element
 * still return the caller default when the field is wider than `dataBits`.
 *
 * Implementation lives on {@link Ptr} in message.ts; this module re-exports
 * free-function aliases matching the janet `capnp_list_get_*` surface.
 */

import type { Ptr } from "./message.ts";

/** Element i as a struct (composite real element, or prim/pointer upgrade). */
export function listGetStruct(list: Ptr, index: number): Ptr {
  return list.listGetStruct(index);
}

/** List(Text) element, or composite downgrade to pointer field @0. */
export function listGetText(list: Ptr, index: number): string {
  return list.listGetText(index);
}

/** Primitive list element, or composite downgrade to field @0. */
export function listGetU8(list: Ptr, index: number, dflt = 0): number {
  return list.listGetU8(index, dflt);
}

export function listGetU16(list: Ptr, index: number, dflt = 0): number {
  return list.listGetU16(index, dflt);
}

export function listGetU32(list: Ptr, index: number, dflt = 0): number {
  return list.listGetU32(index, dflt);
}

export function listGetF32(list: Ptr, index: number, dflt = 0): number {
  return list.listGetF32(index, dflt);
}

export function listGetU64(list: Ptr, index: number, dflt = 0n): bigint {
  return list.listGetU64(index, dflt);
}

export function listGetF64(list: Ptr, index: number, dflt = 0): number {
  return list.listGetF64(index, dflt);
}

/** List(Bool) bit-list element. */
export function listGetBool(list: Ptr, index: number, dflt = false): boolean {
  return list.listGetBool(index, dflt);
}

/** Copy primitive elements into `dest`. Same rules as the getter of that width. */
export function listCopyU8(list: Ptr, dest: Uint8Array, destIndex = 0): number {
  return list.listCopyU8(dest, destIndex);
}

export function listCopyU16(list: Ptr, dest: Uint16Array, destIndex = 0): number {
  return list.listCopyU16(dest, destIndex);
}

export function listCopyU32(list: Ptr, dest: Uint32Array, destIndex = 0): number {
  return list.listCopyU32(dest, destIndex);
}

export function listCopyF32(list: Ptr, dest: Float32Array, destIndex = 0): number {
  return list.listCopyF32(dest, destIndex);
}

export function listCopyU64(list: Ptr, dest: BigUint64Array, destIndex = 0): number {
  return list.listCopyU64(dest, destIndex);
}

export function listCopyF64(list: Ptr, dest: Float64Array, destIndex = 0): number {
  return list.listCopyF64(dest, destIndex);
}

export function listCopyBool(list: Ptr, dest: Uint8Array, destIndex = 0): number {
  return list.listCopyBool(dest, destIndex);
}
