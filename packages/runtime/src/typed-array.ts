/**
 * Facts about a segment's typed array, read through the `%TypedArray%.prototype`
 * getters. Those read the array's own slots, which a subclass cannot override,
 * so a view or a DataView made from them covers the bytes that indexing reads.
 */

const proto = Object.getPrototypeOf(Uint8Array.prototype) as object;

function intrinsic<T>(key: PropertyKey): (this: ArrayBufferView) => T {
  return Object.getOwnPropertyDescriptor(proto, key)!.get as (this: ArrayBufferView) => T;
}

const nameOf = intrinsic<string | undefined>(Symbol.toStringTag);
const bufferOf = intrinsic<ArrayBufferLike>("buffer");
const byteOffsetOf = intrinsic<number>("byteOffset");
const byteLengthOf = intrinsic<number>("byteLength");
const lengthGetter = Object.getOwnPropertyDescriptor(proto, "length")!.get;

/** Typed-array views store multi-byte values in host order. The wire is little-endian. */
export const HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export interface Uint8Bytes {
  readonly buffer: ArrayBufferLike & { readonly resizable?: boolean; readonly growable?: boolean };
  readonly byteOffset: number;
  readonly byteLength: number;
}

/** Where the bytes of `data` lie, or null when `data` is another typed array type, whose indexing reads other values. */
export function uint8Bytes(data: Uint8Array): Uint8Bytes | null {
  if (nameOf.call(data) !== "Uint8Array") return null;
  return { buffer: bufferOf.call(data), byteOffset: byteOffsetOf.call(data), byteLength: byteLengthOf.call(data) };
}

/** Current byte length of `data`, 0 once its buffer is detached or shrunk past it. */
export function uint8ByteLength(data: Uint8Array): number {
  return byteLengthOf.call(data);
}

/** Whether `data.length` resolves to the intrinsic getter, so it reports the live length. */
export function hasIntrinsicLength(data: Uint8Array): boolean {
  for (let o: object | null = data; o !== null; o = Object.getPrototypeOf(o) as object | null) {
    const d = Object.getOwnPropertyDescriptor(o, "length");
    if (d !== undefined) return d.get === lengthGetter;
  }
  return false;
}
