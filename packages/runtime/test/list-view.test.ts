/**
 * Check-once list views. Every value is compared with the per-element getter
 * of the same width, and every creation error with the getter's error.
 */

import { describe, expect, test } from "bun:test";
import {
  CapnpError,
  ElemSize,
  Message,
  MessageBuilder,
  Ptr,
  listViewBool,
  listViewF32,
  listViewF64,
  listViewU16,
  listViewU32,
  listViewU64,
  listViewU8,
  storeF64,
  storeU16,
  storeU32,
  storeU64,
  storeU8,
} from "../src/index.ts";

type Width = "U8" | "U16" | "U32" | "U64" | "F64" | "F32" | "Bool";
const WIDTHS: Width[] = ["U8", "U16", "U32", "U64", "F64", "F32", "Bool"];

function makeView(width: Width, list: Ptr): { length: number; get(i: number): unknown } {
  switch (width) {
    case "U8":
      return listViewU8(list);
    case "U16":
      return listViewU16(list);
    case "U32":
      return listViewU32(list);
    case "U64":
      return listViewU64(list);
    case "F64":
      return listViewF64(list);
    case "F32":
      return listViewF32(list);
    case "Bool":
      return listViewBool(list);
  }
}

function getter(width: Width, list: Ptr, i: number): unknown {
  switch (width) {
    case "U8":
      return list.listGetU8(i);
    case "U16":
      return list.listGetU16(i);
    case "U32":
      return list.listGetU32(i);
    case "U64":
      return list.listGetU64(i);
    case "F64":
      return list.listGetF64(i);
    case "F32":
      return list.listGetF32(i);
    case "Bool":
      return list.listGetBool(i);
  }
}

function caught(f: () => unknown): CapnpError | null {
  try {
    f();
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    return e as CapnpError;
  }
}

function expectCode(f: () => unknown, code: string): CapnpError {
  const e = caught(f);
  expect(e).not.toBeNull();
  expect(e!.code).toBe(code);
  return e!;
}

/**
 * Each width either matches the getter at every index or throws the same
 * error the getter throws. Returns the widths that made a view.
 */
function compareAll(list: Ptr): Width[] {
  const ok: Width[] = [];
  for (const w of WIDTHS) {
    const getterError = caught(() => getter(w, list, 0));
    const viewError = caught(() => makeView(w, list));
    if (getterError) {
      expect(viewError).not.toBeNull();
      expect(viewError!.code).toBe(getterError.code);
      expect(viewError!.message).toBe(getterError.message);
      continue;
    }
    expect(viewError).toBeNull();
    const view = makeView(w, list);
    expect(view.length).toBe(list.listLen());
    for (let i = 0; i < view.length; i++) {
      expect(Object.is(view.get(i), getter(w, list, i))).toBe(true);
    }
    ok.push(w);
  }
  return ok;
}

function flatOf(fill: (b: MessageBuilder) => void, opts?: ConstructorParameters<typeof MessageBuilder>[0]): Uint8Array {
  const b = new MessageBuilder(opts);
  fill(b);
  return b.toFlat();
}

/** A copy of `flat` that starts `shift` bytes into a larger buffer. */
function shifted(flat: Uint8Array, shift: number): Uint8Array {
  const buf = new Uint8Array(flat.length + shift + 8);
  buf.set(flat, shift);
  return buf.subarray(shift, shift + flat.length);
}

const PATTERNS = [
  0x0000000000000000n,
  0x8877665544332211n,
  0xffffffffffffffffn,
  0x7ff8000000000001n,
  0x8000000000000000n,
  0x3ff0000000000000n,
  0x0123456789abcdefn,
  0xfff0000000000000n,
  0x00000000000000ffn,
];

/** One list per element size, filled with mixed bytes, in pointer slots 0-6. */
function allSizes(b: MessageBuilder): void {
  const n = PATTERNS.length;
  const root = b.initRoot(0, 7);
  const bits = root.initPrimList(0, ElemSize.Bit, 13, 1);
  const bb = b.segBytes(bits.seg);
  bb[bits.word * 8] = 0b10110101;
  bb[bits.word * 8 + 1] = 0b00010110;
  const u8 = root.initPrimList(1, ElemSize.Byte, n, 1);
  for (let i = 0; i < n; i++) storeU8(b.segBytes(u8.seg), u8.word * 8 + i, Number(PATTERNS[i]! & 0xffn));
  const u16 = root.initPrimList(2, ElemSize.TwoBytes, n, 2);
  for (let i = 0; i < n; i++) {
    storeU16(b.segBytes(u16.seg), u16.word * 8 + i * 2, Number((PATTERNS[i]! >> 8n) & 0xffffn));
  }
  const u32 = root.initPrimList(3, ElemSize.FourBytes, n, 4);
  for (let i = 0; i < n; i++) {
    storeU32(b.segBytes(u32.seg), u32.word * 8 + i * 4, Number((PATTERNS[i]! >> 16n) & 0xffffffffn));
  }
  const u64 = root.initPrimList(4, ElemSize.EightBytes, n, 8);
  for (let i = 0; i < n; i++) storeU64(b.segBytes(u64.seg), u64.word * 8 + i * 8, PATTERNS[i]!);
  let el = root.initCompositeList(5, n, 2, 1);
  for (let i = 0; i < n; i++) {
    el.setU64(0, PATTERNS[i]!);
    el.setU64(8, ~PATTERNS[i]! & 0xffffffffffffffffn);
    if (i + 1 < n) el = el.nextElement();
  }
  root.initPrimList(6, ElemSize.Void, 4, 0);
}

/** Every list of `allSizes` with each width its getter accepts. */
function validViews(msg: Message): { list: Ptr; w: Width }[] {
  const root = msg.root();
  const out: { list: Ptr; w: Width }[] = [];
  for (let slot = 0; slot < 6; slot++) {
    const list = root.getP(slot, "list");
    for (const w of WIDTHS) if (!caught(() => getter(w, list, 0))) out.push({ list, w });
  }
  return out;
}

describe("list views", () => {
  test("every element size matches the getters, and mismatches throw the getters' SCHEMA", () => {
    const root = Message.viewFlat(flatOf(allSizes)).root();
    expect(compareAll(root.getP(0, "list"))).toEqual(["Bool"]);
    expect(compareAll(root.getP(1, "list"))).toEqual(["U8", "Bool"]);
    expect(compareAll(root.getP(2, "list"))).toEqual(["U8", "U16", "Bool"]);
    expect(compareAll(root.getP(3, "list"))).toEqual(["U8", "U16", "U32", "F32", "Bool"]);
    expect(compareAll(root.getP(4, "list"))).toEqual(WIDTHS);
    expect(compareAll(root.getP(5, "list"))).toEqual(["U8", "U16", "U32", "U64", "F64", "F32"]);
    expect(compareAll(root.getP(6, "list"))).toEqual([]);
    expectCode(() => listViewU64(root.getP(3, "list")), "SCHEMA");
    expectCode(() => listViewU8(root.getP(0, "list")), "SCHEMA");
    expectCode(() => listViewBool(root.getP(5, "list")), "SCHEMA");
    expectCode(() => listViewF32(root.getP(2, "list")), "SCHEMA");
  });

  test("known values: wider-to-narrower reads keep the low-order bytes", () => {
    const root = Message.viewFlat(flatOf(allSizes)).root();
    const u64 = root.getP(4, "list");
    expect(listViewU8(u64).get(1)).toBe(0x11);
    expect(listViewU16(u64).get(1)).toBe(0x2211);
    expect(listViewU32(u64).get(1)).toBe(0x44332211);
    expect(listViewU64(u64).get(1)).toBe(0x8877665544332211n);
    expect(Number.isNaN(listViewF64(u64).get(3))).toBe(true);
    expect(Object.is(listViewF64(u64).get(4), -0)).toBe(true);
    expect(listViewF64(u64).get(5)).toBe(1);
    const composite = root.getP(5, "list");
    expect(listViewU32(composite).get(1)).toBe(0x44332211);
    expect(listViewU64(composite).get(2)).toBe(0xffffffffffffffffn);
    const bits = listViewBool(root.getP(0, "list"));
    expect(Array.from({ length: bits.length }, (_, i) => bits.get(i))).toEqual(
      [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1].map((x) => x === 1),
    );
  });

  test("Bool over a wider list ignores the step and reads packed bits", () => {
    const root = Message.viewFlat(flatOf(allSizes)).root();
    for (const slot of [1, 2, 3, 4]) {
      const list = root.getP(slot, "list");
      const view = listViewBool(list);
      for (let i = 0; i < view.length; i++) expect(view.get(i)).toBe(list.listGetBool(i));
    }
  });

  test("unaligned segment offsets match the getters", () => {
    const flat = flatOf(allSizes);
    for (const shift of [1, 2, 3, 4, 5, 6, 7]) {
      const root = Message.viewFlat(shifted(flat, shift)).root();
      for (let slot = 0; slot < 7; slot++) compareAll(root.getP(slot, "list"));
    }
  });

  test("lists in a second segment match the getters", () => {
    const flat = flatOf(allSizes, { firstWords: 8, fixedSegmentGrowth: true });
    const msg = Message.viewFlat(flat);
    expect(msg.segs.length).toBeGreaterThan(1);
    const root = msg.root();
    const segs = new Set<number>();
    for (let slot = 0; slot < 7; slot++) {
      const list = root.getP(slot, "list");
      segs.add(list.seg);
      compareAll(list);
    }
    expect([...segs].some((s) => s > 0)).toBe(true);
    const odd = Message.viewFlat(shifted(flat, 3)).root();
    for (let slot = 0; slot < 7; slot++) compareAll(odd.getP(slot, "list"));
  });

  test("a large packed UInt32 list and a long Bool list match", () => {
    const n = 5000;
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 2);
      const v = new Uint32Array(n);
      for (let i = 0; i < n; i++) v[i] = Math.imul(i, 2654435761) >>> 0;
      root.initPrimList(0, ElemSize.FourBytes, n, 4, new Uint8Array(v.buffer));
      const bits = root.initPrimList(1, ElemSize.Bit, n, 1);
      const d = b.segBytes(bits.seg);
      for (let i = 0; i < n; i += 3) d[bits.word * 8 + (i >> 3)]! |= 1 << (i & 7);
    });
    const root = Message.viewFlat(flat).root();
    compareAll(root.getP(0, "list"));
    compareAll(root.getP(1, "list"));
  });

  test("a null pointer is an empty view, and an empty list is empty", () => {
    const flat = flatOf((b) => {
      const root = b.initRoot(0, 2);
      root.initPrimList(1, ElemSize.EightBytes, 0, 8);
    });
    const root = Message.viewFlat(flat).root();
    for (const w of WIDTHS) {
      for (const slot of [0, 1]) {
        const view = makeView(w, root.getP(slot));
        expect(view.length).toBe(0);
        expectCode(() => view.get(0), "BOUNDS");
      }
    }
  });

  test("struct and capability pointers throw the KIND error of getP(i, 'list')", () => {
    const seg = new Uint8Array(32);
    // Root: struct with 0 data words and 3 pointers.
    storeU32(seg, 4, 3 << 16);
    // Pointer 0: zero-size struct.
    storeU32(seg, 8, 0xfffffffc);
    // Pointer 1: capability 0.
    storeU32(seg, 16, 3);
    const root = Message.fromSegments([seg]).root();
    expect(root.getP(0).kind).toBe(1);
    expect(root.getP(1).kind).toBe(3);
    for (const slot of [0, 1]) {
      const want = caught(() => root.getP(slot, "list"))!;
      expect(want.code).toBe("KIND");
      for (const w of WIDTHS) {
        const got = expectCode(() => makeView(w, root.getP(slot)), "KIND");
        expect(got.message).toBe(want.message);
      }
    }
    for (const w of WIDTHS) expect(makeView(w, root.getP(2)).length).toBe(0);
  });

  test("an index that is not an integer in [0, length) is BOUNDS", () => {
    for (const shift of [0, 1]) {
      for (const { list, w } of validViews(Message.viewFlat(shifted(flatOf(allSizes), shift)))) {
        const view = makeView(w, list);
        for (const bad of [-1, -0.5, 0.5, view.length, view.length + 0.5, 2 ** 32, 2 ** 32 + 1, Number.NaN, Infinity, -Infinity]) {
          expectCode(() => view.get(bad), "BOUNDS");
        }
        expect(Object.is(view.get(-0), view.get(0))).toBe(true);
        expect(Object.is(view.get(view.length - 1), getter(w, list, view.length - 1))).toBe(true);
      }
    }
  });

  test("elements past the segment are BOUNDS at creation", () => {
    const flat = flatOf(allSizes);
    const msg = Message.viewFlat(flat);
    const words = msg.segs[0]!.words;
    const perWord: [number, number][] = [
      [ElemSize.Bit, 64],
      [ElemSize.Byte, 8],
      [ElemSize.TwoBytes, 4],
      [ElemSize.FourBytes, 2],
      [ElemSize.EightBytes, 1],
    ];
    for (const [esize, n] of perWord) {
      const fits = Ptr.list(msg, 0, words - 1, esize, n, 0, 0, 0);
      const over = Ptr.list(msg, 0, words - 1, esize, n + 1, 0, 0, 0);
      for (const w of WIDTHS) {
        if (caught(() => getter(w, fits, 0))) continue;
        expect(makeView(w, fits).length).toBe(n);
        // Bool reads n + 1 packed bits, which still fit unless the list is a bit list.
        if (w === "Bool" && esize !== ElemSize.Bit) expect(makeView(w, over).length).toBe(n + 1);
        else expectCode(() => makeView(w, over), "BOUNDS");
      }
      compareAll(fits);
    }
    const composite = Ptr.list(msg, 0, words - 2, ElemSize.Composite, 2, 1, 0, 2);
    expectCode(() => listViewU64(composite), "BOUNDS");
    const compositeFits = Ptr.list(msg, 0, words - 3, ElemSize.Composite, 2, 1, 0, 2);
    expect(listViewU64(compositeFits).get(1)).toBe(compositeFits.listGetU64(1));
    expectCode(() => listViewU8(Ptr.list(msg, 0, -1, ElemSize.Byte, 1, 0, 0, 0)), "BOUNDS");
    expectCode(() => listViewU8(Ptr.list(msg, 0, 0.5, ElemSize.Byte, 1, 0, 0, 0)), "BOUNDS");
    expectCode(() => listViewU8(Ptr.list(msg, 7, 0, ElemSize.Byte, 1, 0, 0, 0)), "SEGMENT");
  });

  test("the segment word count bounds the view even when the buffer is longer", () => {
    const data = new Uint8Array(64);
    const msg = Message.fromSegments([{ data, words: 2 }]);
    expectCode(() => listViewU8(Ptr.list(msg, 0, 1, ElemSize.Byte, 9, 0, 0, 0)), "BOUNDS");
    expect(listViewU8(Ptr.list(msg, 0, 1, ElemSize.Byte, 8, 0, 0, 0)).length).toBe(8);
  });

  test("in-place writes to the segment are visible", () => {
    for (const shift of [0, 1]) {
      const flat = shifted(flatOf(allSizes), shift);
      const root = Message.viewFlat(flat).root();
      const list = root.getP(4, "list");
      const views = WIDTHS.map((w) => makeView(w, list));
      const data = list.msg.segs[list.seg]!.data;
      storeU64(data, list.word * 8 + 8, 0x0102030405060708n);
      storeF64(data, list.word * 8 + 16, 2.5);
      for (let k = 0; k < WIDTHS.length; k++) {
        for (let i = 0; i < 3; i++) {
          expect(Object.is(views[k]!.get(i), getter(WIDTHS[k]!, list, i))).toBe(true);
        }
      }
      expect(listViewU64(list).get(1)).toBe(0x0102030405060708n);
      expect(views[3]!.get(1)).toBe(0x0102030405060708n);
      expect(views[4]!.get(2)).toBe(2.5);
    }
  });

  test("a replaced segment entry or buffer throws SEGMENT instead of reading the old bytes", () => {
    for (const shift of [0, 1]) {
      const flat = flatOf(allSizes);
      for (const { list, w } of validViews(Message.viewFlat(shifted(flat, shift)))) {
        const msg = list.msg;
        const view = makeView(w, list);
        const before = view.get(0);
        const old = msg.segs[list.seg]!;
        msg.segs[list.seg] = { data: old.data.slice(), words: old.words };
        expectCode(() => view.get(0), "SEGMENT");
        expectCode(() => view.get(view.length), "BOUNDS");
        msg.segs[list.seg] = old;
        expect(Object.is(view.get(0), before)).toBe(true);

        const mutable = old as { data: Uint8Array; words: number };
        const oldData = mutable.data;
        mutable.data = oldData.slice();
        expectCode(() => view.get(0), "SEGMENT");
        mutable.data = oldData;
        expect(Object.is(view.get(0), before)).toBe(true);

        // A new view over the replacement segment reads it.
        msg.segs[list.seg] = { data: old.data.slice(), words: old.words };
        expect(Object.is(makeView(w, list).get(0), getter(w, list, 0))).toBe(true);
        msg.segs[list.seg] = old;
      }
    }
  });

  test("a detached buffer throws SEGMENT", () => {
    for (const shift of [0, 1]) {
      const flat = flatOf(allSizes);
      const own = new Uint8Array(flat.length + shift);
      own.set(flat, shift);
      const views = validViews(Message.viewFlat(own.subarray(shift))).map(({ list, w }) => makeView(w, list));
      expect(views.length).toBe(24);
      structuredClone(own.buffer, { transfer: [own.buffer] });
      for (const v of views) {
        expectCode(() => v.get(0), "SEGMENT");
        expectCode(() => v.get(-1), "BOUNDS");
      }
    }
  });

  test("segment data of another typed array type throws SEGMENT at creation", () => {
    class Tagged extends Int8Array {
      override get [Symbol.toStringTag](): "Int8Array" {
        return "Uint8Array" as "Int8Array";
      }
    }
    const flat = flatOf(allSizes);
    for (const Kind of [Int8Array, Tagged]) {
      for (const { list, w } of validViews(Message.viewFlat(flat.slice()))) {
        const old = list.msg.segs[list.seg]!;
        const data = new Kind(old.data.buffer, old.data.byteOffset, old.data.length);
        list.msg.segs[list.seg] = { data: data as unknown as Uint8Array, words: old.words };
        expectCode(() => makeView(w, list), "SEGMENT");
      }
    }
    class Bytes extends Uint8Array {}
    class OtherOffset extends Uint8Array {
      override get byteOffset(): number {
        return 8;
      }
    }
    for (const Kind of [Bytes, OtherOffset]) {
      for (const { list, w } of validViews(Message.viewFlat(flat.slice()))) {
        const old = list.msg.segs[list.seg]!;
        const data = new Kind(old.data.length);
        data.set(old.data);
        list.msg.segs[list.seg] = { data, words: old.words };
        const view = makeView(w, list);
        for (let i = 0; i < view.length; i++) expect(Object.is(view.get(i), getter(w, list, i))).toBe(true);
      }
    }
  });

  test("an index that is not an integer number in [0, length) throws BOUNDS from every view", () => {
    const bad: unknown[] = [
      undefined,
      null,
      true,
      false,
      "x",
      "0",
      "1",
      "buffer",
      "byteOffset",
      "byteLength",
      "length",
      "subarray",
      "set",
      "toString",
      "constructor",
      "__proto__",
      Symbol.iterator,
      Symbol("x"),
      0n,
      new Number(0),
      [0],
      { toString: () => "buffer" },
      { valueOf: () => 0 },
    ];
    for (const shift of [0, 1]) {
      const views = validViews(Message.viewFlat(shifted(flatOf(allSizes), shift)));
      expect(views.length).toBe(24);
      for (const { list, w } of views) {
        const view = makeView(w, list) as { get(i: unknown): unknown };
        for (const k of bad) expectCode(() => view.get(k), "BOUNDS");
      }
    }
  });

  test("a detached buffer throws SEGMENT when a Uint8Array subclass keeps its old length", () => {
    class StaleLength extends Uint8Array {
      override get length(): number {
        return 1 << 20;
      }
    }
    for (const shift of [0, 1]) {
      const flat = flatOf(allSizes);
      const ab = new ArrayBuffer(flat.length + shift);
      new Uint8Array(ab).set(flat, shift);
      const msg = Message.viewFlat(new Uint8Array(ab, shift, flat.length));
      const old = msg.segs[0]!;
      msg.segs[0] = { data: new StaleLength(ab, old.data.byteOffset, old.data.byteLength), words: old.words };
      const views = validViews(msg).map(({ list, w }) => makeView(w, list));
      expect(views.length).toBe(24);
      structuredClone(ab, { transfer: [ab] });
      for (const v of views) {
        expectCode(() => v.get(0), "SEGMENT");
        expectCode(() => v.get(-1), "BOUNDS");
      }
    }
  });

  const resizable = typeof (ArrayBuffer.prototype as { resize?: unknown }).resize === "function";
  type Rab = ArrayBuffer & { resize(n: number): void };
  const rabOf = (n: number, max: number): Rab =>
    new (ArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => Rab)(n, { maxByteLength: max });

  test.skipIf(!resizable)("a resizable buffer shrunk past the segment throws SEGMENT", () => {
    const flat = flatOf(allSizes);
    const body = flat.subarray(8);
    for (const tracking of [false, true]) {
      const rab = rabOf(body.length + 64, body.length + 128);
      const data = tracking ? new Uint8Array(rab) : new Uint8Array(rab, 0, body.length + 64);
      data.set(body);
      const msg = Message.fromSegments([{ data, words: body.length / 8 }]);
      const lists = validViews(msg);
      expect(lists.length).toBe(24);
      const views = lists.map(({ list, w }) => ({ list, w, view: makeView(w, list) }));
      for (const { list, w, view } of views) {
        for (let i = 0; i < view.length; i++) expect(Object.is(view.get(i), getter(w, list, i))).toBe(true);
      }
      // A fixed-length `data` is now out of bounds while every list stays
      // inside the buffer. A tracking `data` keeps only the root pointer.
      rab.resize(tracking ? 8 : body.length - 8);
      for (const { view } of views) {
        expectCode(() => view.get(0), "SEGMENT");
        expectCode(() => view.get(-1), "BOUNDS");
        expectCode(() => view.get(view.length), "BOUNDS");
      }
    }
  });

  test.skipIf(!resizable)("a resizable buffer that grows keeps the values", () => {
    const flat = flatOf(allSizes);
    const body = flat.subarray(8);
    const rab = rabOf(body.length, body.length + 128);
    const data = new Uint8Array(rab);
    data.set(body);
    const msg = Message.fromSegments([{ data, words: body.length / 8 }]);
    const views = validViews(msg).map(({ list, w }) => ({ list, w, view: makeView(w, list) }));
    rab.resize(body.length + 64);
    for (const { list, w, view } of views) {
      for (let i = 0; i < view.length; i++) expect(Object.is(view.get(i), getter(w, list, i))).toBe(true);
    }
  });
});
