/** Scalars of a struct: the wire holds value XOR default, and an offset outside the data section gives the default. */
import { describe, expect, test } from "bun:test";
import { Message, MessageBuilder, type Ptr, f32ToBits, f64ToBits } from "../src/index.ts";

const FLOATS = [0, -0, 1, -1.5, 0.1, 5e-324, Number.MAX_VALUE, Infinity, -Infinity, NaN];
const INTEGERS = [0n, 1n, 0x0123456789abcdefn, 2n ** 63n - 1n, 2n ** 63n, 2n ** 64n - 1n];

/** A struct of two data words between two words of ones. */
function twoWords(): Ptr {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 3);
  root.setData(0, new Uint8Array(8).fill(0xff));
  root.initStruct(1, 2, 0).setU64(0, 0x1122334455667788n);
  root.setData(2, new Uint8Array(8).fill(0xff));
  return Message.fromFlat(b.toFlat()).root().getP(1);
}

describe("scalar fields", () => {
  test("a double with every default", () => {
    for (const value of FLOATS) {
      for (const dflt of FLOATS) {
        const b = new MessageBuilder();
        b.initRoot(1, 0).setF64(0, value, dflt);
        expect(b.loadW(0, 1)).toBe(f64ToBits(value) ^ f64ToBits(dflt));
        expect(Message.fromFlat(b.toFlat()).root().getF64(0, dflt)).toBe(value);
      }
    }
  });

  test("a float with every default", () => {
    for (const value of FLOATS) {
      for (const dflt of FLOATS) {
        const b = new MessageBuilder();
        b.initRoot(1, 0).setF32(4, value, dflt);
        expect(b.loadW(0, 1) >> 32n).toBe(BigInt((f32ToBits(value) ^ f32ToBits(dflt)) >>> 0));
        expect(Message.fromFlat(b.toFlat()).root().getF32(4, dflt)).toBe(Math.fround(value));
      }
    }
  });

  test("a 64-bit integer with every default", () => {
    for (const value of INTEGERS) {
      for (const dflt of INTEGERS) {
        const b = new MessageBuilder();
        b.initRoot(1, 0).setU64(0, value, dflt);
        expect(b.loadW(0, 1)).toBe(value ^ dflt);
        expect(Message.fromFlat(b.toFlat()).root().getU64(0, dflt)).toBe(value);
      }
    }
  });

  test("an offset before, behind or across the end of the data section reads the default", () => {
    const s = twoWords();
    expect(s.getU64(0)).toBe(0x1122334455667788n);
    for (const at of [-8, -4, -1, 16, 24, 2 ** 32]) {
      expect(s.getU8(at, 7)).toBe(7);
      expect(s.getU16(at, 7)).toBe(7);
      expect(s.getU32(at, 7)).toBe(7);
      expect(s.getU64(at, 7n)).toBe(7n);
      expect(s.getF32(at, 7)).toBe(7);
      expect(s.getF64(at, 7)).toBe(7);
      expect(s.getBool(at * 8, true)).toBe(true);
    }
    expect(s.getU16(15, 7)).toBe(7);
    expect(s.getU32(14, 7)).toBe(7);
    expect(s.getU64(12, 7n)).toBe(7n);
    expect(s.getF32(14, 7)).toBe(7);
    expect(s.getF64(12, 7)).toBe(7);
  });
});
