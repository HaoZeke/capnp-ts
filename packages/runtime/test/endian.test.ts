/** Every load and store gives the bytes and values of a little-endian `DataView`. */
import { describe, expect, test } from "bun:test";
import {
  bitsToF32,
  bitsToF64,
  f32ToBits,
  f64ToBits,
  loadF32,
  loadF64,
  loadI16,
  loadI32,
  loadI64,
  loadI8,
  loadU16,
  loadU32,
  loadU64,
  loadU8,
  storeF32,
  storeF64,
  storeI16,
  storeI32,
  storeI64,
  storeI8,
  storeU16,
  storeU32,
  storeU64,
  storeU8,
} from "../src/index.ts";

const INTEGERS = [0n, 1n, 0x7fn, 0x80n, 0xffn, 0x0123456789abcdefn, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n];
const FLOATS = [0, -0, 1, -1.5, 0.1, 5e-324, 2 ** -1022, 1.4e-45, Number.MAX_VALUE, Infinity, -Infinity, NaN];

/** `write` against `reference`, at an offset that is no multiple of the width. */
function sameBytes(
  write: (buf: Uint8Array, off: number) => void,
  reference: (view: DataView, off: number) => void,
): void {
  const got = new Uint8Array(16).fill(0xa5);
  const want = got.slice();
  write(got, 3);
  reference(new DataView(want.buffer), 3);
  expect(got).toEqual(want);
}

/** Sixteen bytes with `value` at offset 3. */
function holding(value: bigint): { buf: Uint8Array; view: DataView } {
  const buf = new Uint8Array(16).fill(0xa5);
  const view = new DataView(buf.buffer);
  view.setBigUint64(3, value, true);
  return { buf, view };
}

describe("little-endian scalars", () => {
  test("integers", () => {
    for (const value of INTEGERS) {
      const n = Number(value & 0xffffffffn);
      sameBytes((b, at) => storeU8(b, at, n), (v, at) => v.setUint8(at, n));
      sameBytes((b, at) => storeI8(b, at, n), (v, at) => v.setInt8(at, n));
      sameBytes((b, at) => storeU16(b, at, n), (v, at) => v.setUint16(at, n, true));
      sameBytes((b, at) => storeI16(b, at, n), (v, at) => v.setInt16(at, n, true));
      sameBytes((b, at) => storeU32(b, at, n), (v, at) => v.setUint32(at, n, true));
      sameBytes((b, at) => storeI32(b, at, n), (v, at) => v.setInt32(at, n, true));
      sameBytes((b, at) => storeU64(b, at, value), (v, at) => v.setBigUint64(at, value, true));
      sameBytes((b, at) => storeI64(b, at, value), (v, at) => v.setBigInt64(at, value, true));

      const { buf, view } = holding(value);
      expect(loadU8(buf, 3)).toBe(view.getUint8(3));
      expect(loadI8(buf, 3)).toBe(view.getInt8(3));
      expect(loadU16(buf, 3)).toBe(view.getUint16(3, true));
      expect(loadI16(buf, 3)).toBe(view.getInt16(3, true));
      expect(loadU32(buf, 3)).toBe(view.getUint32(3, true));
      expect(loadI32(buf, 3)).toBe(view.getInt32(3, true));
      expect(loadU64(buf, 3)).toBe(view.getBigUint64(3, true));
      expect(loadI64(buf, 3)).toBe(view.getBigInt64(3, true));
    }
  });

  test("a 64-bit value outside the range wraps", () => {
    for (const value of [-1n, 2n ** 64n, -(2n ** 63n) - 1n, 2n ** 70n + 5n]) {
      sameBytes((b, at) => storeU64(b, at, value), (v, at) => v.setBigUint64(at, value, true));
      sameBytes((b, at) => storeI64(b, at, value), (v, at) => v.setBigInt64(at, value, true));
    }
  });

  test("floats", () => {
    for (const value of FLOATS) {
      sameBytes((b, at) => storeF32(b, at, value), (v, at) => v.setFloat32(at, value, true));
      sameBytes((b, at) => storeF64(b, at, value), (v, at) => v.setFloat64(at, value, true));

      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value);
      expect(f64ToBits(value)).toBe(view.getBigUint64(0));
      expect(bitsToF64(view.getBigUint64(0))).toBe(value);
      view.setFloat32(0, value);
      expect(f32ToBits(value)).toBe(view.getUint32(0));
      expect(bitsToF32(view.getUint32(0))).toBe(Math.fround(value));

      const buf = new Uint8Array(16);
      new DataView(buf.buffer).setFloat64(3, value, true);
      expect(loadF64(buf, 3)).toBe(value);
      new DataView(buf.buffer).setFloat32(3, value, true);
      expect(loadF32(buf, 3)).toBe(Math.fround(value));
    }
  });
});
