/**
 * Pointer words as two signed 32-bit halves, `lo` and `hi`. The reader takes
 * them this way, because a bigint has to be allocated for every pointer.
 * `pointer.ts` names the same fields of a whole word.
 */

import { loadI32 } from "./endian.ts";
import { WORD_BYTES } from "./kinds.ts";

/** Low half of the pointer word at `word`. */
export function loOf(data: Uint8Array, word: number): number {
  return loadI32(data, word * WORD_BYTES);
}

/** High half of the pointer word at `word`. */
export function hiOf(data: Uint8Array, word: number): number {
  return loadI32(data, word * WORD_BYTES + 4);
}

export function kindOf(lo: number): number {
  return lo & 3;
}

/** Signed word offset of a struct or list pointer. */
export function offsetOf(lo: number): number {
  return lo >> 2;
}

export function dwordsOf(hi: number): number {
  return hi & 0xffff;
}

export function pwordsOf(hi: number): number {
  return hi >>> 16;
}

export function esizeOf(hi: number): number {
  return hi & 7;
}

export function countOf(hi: number): number {
  return hi >>> 3;
}

/** Element count in the tag of a composite list, 29 of the 30 offset bits. */
export function tagCountOf(lo: number): number {
  return (lo >>> 2) & 0x1fffffff;
}

export function isDoubleFar(lo: number): boolean {
  return (lo & 4) !== 0;
}

/** Word of the landing pad of a far pointer. */
export function padOf(lo: number): number {
  return lo >>> 3;
}

/** Segment of a far pointer, or the index of a capability. */
export function idOf(hi: number): number {
  return hi >>> 0;
}
