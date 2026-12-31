/**
 * Float32 list getter, copy and view.
 *
 * The frames are the ones Cap'n Proto C++ 1.6.1 wrote in
 * schema-evolution-oracle.c++ (rows LF32>LF32, LSF32>LF32 and LU64>LF32 of
 * golden/schema-evolution-161.txt). The bits in each expectation are what
 * `List(Float32)::Reader::operator[]` returned there, copied with memcpy.
 */

import { describe, expect, test } from "bun:test";
import {
  CapnpError,
  ElemSize,
  Message,
  MessageBuilder,
  bitsToF32,
  listCopyF32,
  listGetF32,
  listViewF32,
} from "../src/index.ts";

function frame(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
}

/** List(Float32) [1.5, 0x7fa00001, 0xffc12345, -0, +Infinity] as C++ 1.6.1 wrote it. */
const F32_LIST = frame(
  "00000000050000000000000000000100010000002c0000000000c03f0100a07f4523c1ff000000800000807f00000000",
);
const F32_BITS = [0x3fc00000, 0x7fa00001, 0xffc12345, 0x80000000, 0x7f800000];

/** List(SF32) where SF32 is { a :Float32; b :Float32 = 2.5 }, a = [0x7fa00001, -2]. */
const F32_STRUCTS = frame(
  "00000000050000000000000000000100010000001700000008000000010000000100a07f0000a07f000000c00000207f",
);

/** List(UInt64) [0x0123456789abcdef, 0xfedcba9876543210, 4]. */
const U64_LIST = frame(
  "00000000050000000000000000000100010000001d000000efcdab89674523011032547698badcfe0400000000000000",
);

/** List(UInt16) [0x1234, 0xcdef, 2]. */
const U16_LIST = frame("00000000030000000000000000000100010000001b0000003412efcd02000000");

function rootList(flat: Uint8Array) {
  return Message.fromFlat(flat).root().getP(0);
}

function copiedBits(list: ReturnType<typeof rootList>): number[] {
  const dest = new Float32Array(list.listLen());
  expect(list.listCopyF32(dest)).toBe(dest.length);
  return [...new Uint32Array(dest.buffer)];
}

function sameValue(got: number, bits: number): boolean {
  const want = bitsToF32(bits);
  return Number.isNaN(want) ? Number.isNaN(got) : Object.is(got, want);
}

function errorOf(f: () => unknown): CapnpError {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    return e as CapnpError;
  }
  throw new Error("expected a CapnpError");
}

describe("Float32 lists", () => {
  test("a List(Float32) reads the values C++ 1.6.1 reads, and copy keeps the NaN bits", () => {
    const list = rootList(F32_LIST);
    const view = listViewF32(list);
    expect(view.length).toBe(F32_BITS.length);
    for (let i = 0; i < F32_BITS.length; i++) {
      expect(sameValue(list.listGetF32(i), F32_BITS[i]!)).toBe(true);
      expect(sameValue(listGetF32(list, i), F32_BITS[i]!)).toBe(true);
      expect(sameValue(view.get(i), F32_BITS[i]!)).toBe(true);
    }
    expect(Object.is(list.listGetF32(3), -0)).toBe(true);
    expect(copiedBits(list)).toEqual(F32_BITS);
  });

  test("a struct list downgrades to its first Float32, strided copy keeps the NaN bits", () => {
    const list = rootList(F32_STRUCTS);
    expect(copiedBits(list)).toEqual([0x7fa00001, 0xc0000000]);
    expect(Number.isNaN(list.listGetF32(0))).toBe(true);
    expect(list.listGetF32(1)).toBe(-2);
    expect(listViewF32(list).get(1)).toBe(-2);
  });

  test("a UInt64 list reads its low-order 32 bits", () => {
    const list = rootList(U64_LIST);
    expect(copiedBits(list)).toEqual([0x89abcdef, 0x76543210, 4]);
    for (const [i, bits] of [0x89abcdef, 0x76543210, 4].entries()) {
      expect(sameValue(list.listGetF32(i), bits)).toBe(true);
      expect(sameValue(listViewF32(list).get(i), bits)).toBe(true);
    }
  });

  test("a narrower list is the SCHEMA error of listGetU32, and List(Float64) refuses List(Float32)", () => {
    const narrow = rootList(U16_LIST);
    const want = errorOf(() => narrow.listGetU32(0));
    expect(want.code).toBe("SCHEMA");
    expect(want.message).toBe(
      "expected expectedDataBitsPerElement <= dataSize [32 <= 16]; Schema mismatch: Message contained list with incompatible element type.",
    );
    for (const f of [
      () => narrow.listGetF32(0),
      () => narrow.listGetF32(99),
      () => listCopyF32(narrow, new Float32Array(3)),
      () => listViewF32(narrow),
    ]) {
      const got = errorOf(f);
      expect(got.code).toBe(want.code);
      expect(got.message).toBe(want.message);
    }
    expect(errorOf(() => rootList(F32_LIST).listGetF64(0)).code).toBe("SCHEMA");
  });

  test("index, default and destination rules follow listGetU32 and listCopyU32", () => {
    const list = rootList(F32_LIST);
    expect(list.listGetF32(5)).toBe(0);
    expect(list.listGetF32(5, 7.5)).toBe(7.5);
    expect(list.listGetU32(5, 7)).toBe(7);
    expect(errorOf(() => list.listGetF32(-1)).code).toBe(errorOf(() => list.listGetU32(-1)).code);
    expect(list.listGetF32(1.5)).toBe(bitsToF32(0x7fa00001));

    const short = new Float32Array(3);
    expect(listCopyF32(list, short, 1)).toBe(2);
    expect([...new Uint32Array(short.buffer)]).toEqual([0, 0x3fc00000, 0x7fa00001]);
    expect(errorOf(() => list.listCopyF32(short, 4)).code).toBe("BOUNDS");

    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    root.initPrimList(0, ElemSize.FourBytes, 0, 4);
    const msg = Message.fromFlat(b.toFlat()).root();
    expect(msg.getP(0).listCopyF32(new Float32Array(1))).toBe(0);
    expect(listViewF32(msg.getP(0)).length).toBe(0);
    expect(listViewF32(msg.getP(1)).length).toBe(0);
    expect(msg.getP(1).listGetF32(0, 3)).toBe(3);
    expect(msg.getP(1).listCopyF32(new Float32Array(1))).toBe(0);
  });
});
