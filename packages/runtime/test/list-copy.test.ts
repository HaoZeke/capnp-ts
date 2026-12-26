/**
 * Bulk primitive-list copy. The element rules match the per-element getters.
 */

import { describe, expect, test } from "bun:test";
import {
  CapnpError,
  ElemSize,
  Message,
  MessageBuilder,
  listCopyU32,
  listCopyU64,
  storeF64,
  storeU16,
  storeU32,
  storeU64,
  storeU8,
} from "../src/index.ts";

function flatOf(fill: (b: MessageBuilder) => void): Uint8Array {
  const b = new MessageBuilder();
  fill(b);
  return b.toFlat();
}

function rootList(flat: Uint8Array) {
  return Message.viewFlat(flat).root().getP(0, "list");
}

describe("primitive list bulk copy", () => {
  test("UInt64 copy matches the getter, including a short view", () => {
    const n = 1000;
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 1);
      const slot = root.initPrimList(0, ElemSize.EightBytes, n, 8);
      const data = b.segBytes(slot.seg);
      for (let i = 0; i < n; i++) {
        const v = (BigInt(i) << 32n) | BigInt(0xffff0000 + i);
        storeU64(data, slot.word * 8 + i * 8, v);
      }
    });
    const list = rootList(flat);
    const dest = new BigUint64Array(n + 4);
    expect(list.listCopyU64(dest.subarray(2))).toBe(n);
    for (let i = 0; i < n; i++) expect(dest[i + 2]).toBe(list.listGetU64(i));
    expect(dest[0]).toBe(0n);
    expect(dest[1]).toBe(0n);

    const short = new BigUint64Array(3);
    expect(listCopyU64(list, short, 1)).toBe(2);
    expect(short[0]).toBe(0n);
    expect(short[1]).toBe(list.listGetU64(0));
    expect(short[2]).toBe(list.listGetU64(1));
  });

  test("UInt8, UInt16, UInt32 and Float64 copies match their getters", () => {
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 4);
      const u8 = root.initPrimList(0, ElemSize.Byte, 5, 1);
      const p8 = b.segBytes(u8.seg);
      for (let i = 0; i < 5; i++) storeU8(p8, u8.word * 8 + i, 200 + i);
      const u16 = root.initPrimList(1, ElemSize.TwoBytes, 4, 2);
      const p16 = b.segBytes(u16.seg);
      for (let i = 0; i < 4; i++) storeU16(p16, u16.word * 8 + i * 2, 0x8000 + i);
      const u32 = root.initPrimList(2, ElemSize.FourBytes, 3, 4);
      const p32 = b.segBytes(u32.seg);
      for (let i = 0; i < 3; i++) storeU32(p32, u32.word * 8 + i * 4, 0x80000000 + i);
      const f64 = root.initPrimList(3, ElemSize.EightBytes, 4, 8);
      const pf = b.segBytes(f64.seg);
      const values = [0.25, -0, Number.NaN, Number.POSITIVE_INFINITY];
      for (let i = 0; i < values.length; i++) storeF64(pf, f64.word * 8 + i * 8, values[i]!);
    });
    const root = Message.viewFlat(flat).root();

    const b8 = new Uint8Array(5);
    expect(root.getP(0, "list").listCopyU8(b8)).toBe(5);
    expect([...b8]).toEqual([200, 201, 202, 203, 204]);

    const b16 = new Uint16Array(4);
    expect(root.getP(1, "list").listCopyU16(b16)).toBe(4);
    expect([...b16]).toEqual([0x8000, 0x8001, 0x8002, 0x8003]);

    const b32 = new Uint32Array(3);
    expect(listCopyU32(root.getP(2, "list"), b32)).toBe(3);
    expect([...b32]).toEqual([0x80000000, 0x80000001, 0x80000002]);

    const bf = new Float64Array(4);
    expect(root.getP(3, "list").listCopyF64(bf)).toBe(4);
    expect(bf[0]).toBe(0.25);
    expect(Object.is(bf[1], -0)).toBe(true);
    expect(Number.isNaN(bf[2])).toBe(true);
    expect(bf[3]).toBe(Number.POSITIVE_INFINITY);
  });

  test("a strided Float64 list keeps the wire NaN payload", () => {
    const patterns = [0x7ff0000000000001n, 0xfff8000000000001n, 0x7ff7ffffffffffffn, 0x3ff0000000000000n];
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 1);
      let el = root.initCompositeList(0, patterns.length, 2, 0);
      for (let i = 0; i < patterns.length; i++) {
        el.setU64(0, patterns[i]!);
        el.setU64(8, 1n);
        if (i + 1 < patterns.length) el = el.nextElement();
      }
    });
    const list = rootList(flat);
    const dest = new Float64Array(patterns.length + 1);
    expect(list.listCopyF64(dest.subarray(1))).toBe(patterns.length);
    const raw = new BigUint64Array(dest.buffer, dest.byteOffset, dest.length);
    expect(raw[0]).toBe(0n);
    for (let i = 0; i < patterns.length; i++) {
      expect(raw[i + 1]).toBe(patterns[i]!);
      expect(Number.isNaN(list.listGetF64(i)) || list.listGetF64(i) === 1).toBe(true);
    }

    const packed = flatOf((b) => {
      const root = b.initRoot(0, 1);
      const slot = root.initPrimList(0, ElemSize.EightBytes, patterns.length, 8);
      const data = b.segBytes(slot.seg);
      for (let i = 0; i < patterns.length; i++) storeU64(data, slot.word * 8 + i * 8, patterns[i]!);
    });
    const prim = rootList(packed);
    const got = new Float64Array(patterns.length);
    expect(prim.listCopyF64(got)).toBe(patterns.length);
    const primRaw = new BigUint64Array(got.buffer, got.byteOffset, got.length);
    for (let i = 0; i < patterns.length; i++) expect(primRaw[i]).toBe(patterns[i]!);
  });

  test("a wider struct list is strided, and a demotion keeps the low bytes", () => {
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 1);
      let el = root.initCompositeList(0, 3, 2, 0);
      for (let i = 0; i < 3; i++) {
        el.setU64(0, BigInt(100 + i));
        el.setU64(8, BigInt(900 + i));
        if (i + 1 < 3) el = el.nextElement();
      }
    });
    const list = rootList(flat);
    const wide = new BigUint64Array(3);
    expect(list.listCopyU64(wide)).toBe(3);
    expect([...wide]).toEqual([100n, 101n, 102n]);
    for (let i = 0; i < 3; i++) expect(wide[i]).toBe(list.listGetU64(i));

    const u64 = flatOf((b) => {
      const root = b.initRoot(0, 1);
      const slot = root.initPrimList(0, ElemSize.EightBytes, 2, 8);
      const data = b.segBytes(slot.seg);
      storeU64(data, slot.word * 8, 0x1122334455667788n);
      storeU64(data, slot.word * 8 + 8, 0xaabbccddeeff0011n);
    });
    const demoted = rootList(u64);
    const low = new Uint32Array(2);
    expect(demoted.listCopyU32(low)).toBe(2);
    expect(low[0]).toBe(demoted.listGetU32(0));
    expect(low[1]).toBe(demoted.listGetU32(1));
    expect(low[0]).toBe(0x55667788);
    expect(low[1]).toBe(0xeeff0011);
  });

  test("bool bits unpack to 0 and 1", () => {
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 1);
      const slot = root.initPrimList(0, ElemSize.Bit, 10, 1);
      const data = b.segBytes(slot.seg);
      data[slot.word * 8] = 0b10110001;
      data[slot.word * 8 + 1] = 0b00000010;
    });
    const list = rootList(flat);
    const bits = new Uint8Array(10);
    expect(list.listCopyBool(bits)).toBe(10);
    const want = [1, 0, 0, 0, 1, 1, 0, 1, 0, 1];
    expect([...bits]).toEqual(want);
    for (let i = 0; i < 10; i++) expect(list.listGetBool(i)).toBe(want[i] === 1);
  });

  test("an empty list copies nothing, and a mismatch is SCHEMA", () => {
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 1);
      root.initPrimList(0, ElemSize.Byte, 0, 1);
    });
    const list = rootList(flat);
    expect(list.listCopyU8(new Uint8Array(4))).toBe(0);
    expect(() => list.listCopyU64(new BigUint64Array(1))).toThrow(CapnpError);
    try {
      list.listCopyU64(new BigUint64Array(1));
    } catch (e) {
      expect((e as CapnpError).code).toBe("SCHEMA");
    }
    expect(() => list.listCopyU64(new BigUint64Array(1), -1)).toThrow(CapnpError);
  });

  test("a non-list copies nothing", () => {
    const flat = flatOf((b) => {
      b.initRoot(0, 1);
    });
    const ptr = Message.viewFlat(flat).root().getP(0);
    expect(ptr.listCopyU32(new Uint32Array(2))).toBe(0);
  });
});
