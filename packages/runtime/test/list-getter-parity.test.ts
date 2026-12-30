/**
 * The per-element primitive list getters against a transcription of the 0.2.7
 * getters. Values, error codes, error messages and the order of the checks
 * must stay the same for valid, wrong-kind, out-of-range, stale and
 * multi-segment lists.
 */

import { describe, expect, test } from "bun:test";
import {
  CapnpError,
  ElemSize,
  Message,
  MessageBuilder,
  Ptr,
  PtrKind,
  assertCapnp,
  listGetBool,
  listGetF64,
  listGetU16,
  listGetU32,
  listGetU64,
  listGetU8,
  type SegmentView,
} from "../src/index.ts";

// The 0.2.7 byte loads. Bytes past the end of the buffer read as undefined,
// which `|` turns into 0 and a plain byte read returns as is.
const SCRATCH = new ArrayBuffer(8);
const F64 = new Float64Array(SCRATCH);
const U64 = new BigUint64Array(SCRATCH);
const U32 = new Uint32Array(SCRATCH);
const LO = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 0 : 1;

function refI32(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16) | (buf[off + 3]! << 24);
}
function refU16(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << 8);
}
function refU32(buf: Uint8Array, off: number): number {
  return refI32(buf, off) >>> 0;
}
function refHalves(buf: Uint8Array, off: number): void {
  U32[LO] = refI32(buf, off);
  U32[1 - LO] = refI32(buf, off + 4);
}
function refU64(buf: Uint8Array, off: number): bigint {
  refHalves(buf, off);
  return U64[0]!;
}
function refF64(buf: Uint8Array, off: number): number {
  refHalves(buf, off);
  return F64[0]!;
}

function refDataBits(esize: number): number {
  switch (esize) {
    case ElemSize.Bit:
      return 1;
    case ElemSize.Byte:
      return 8;
    case ElemSize.TwoBytes:
      return 16;
    case ElemSize.FourBytes:
      return 32;
    case ElemSize.EightBytes:
      return 64;
    default:
      return 0;
  }
}

function refElementAt(p: Ptr, index: number, bits: number): number {
  if (p.kind !== PtrKind.List) return -1;
  assertCapnp(index >= 0, "BOUNDS");
  p.assertListCompat(bits, 0);
  if (index >= p.count) return -1;
  const step = p.esize === ElemSize.Composite ? p.stepWords * 8 : refDataBits(p.esize) / 8;
  return p.word * 8 + Math.floor(index) * step;
}

type Getter = "U8" | "U16" | "U32" | "U64" | "F64" | "Bool";
const GETTERS: Getter[] = ["U8", "U16", "U32", "U64", "F64", "Bool"];
const DEFAULTS: Record<Getter, unknown> = {
  U8: 0x5a,
  U16: 0x5a5a,
  U32: 0x5a5a5a5a,
  U64: 0x5a5an,
  F64: -2.5,
  Bool: true,
};

function reference(p: Ptr, g: Getter, index: number, dflt?: unknown): unknown {
  const buf = (): Uint8Array => p.msg.segs[p.seg]!.data;
  switch (g) {
    case "U8": {
      const at = refElementAt(p, index, 8);
      return at < 0 ? (dflt ?? 0) : buf()[at];
    }
    case "U16": {
      const at = refElementAt(p, index, 16);
      return at < 0 ? (dflt ?? 0) : refU16(buf(), at);
    }
    case "U32": {
      const at = refElementAt(p, index, 32);
      return at < 0 ? (dflt ?? 0) : refU32(buf(), at);
    }
    case "U64": {
      const at = refElementAt(p, index, 64);
      return at < 0 ? (dflt ?? 0n) : refU64(buf(), at);
    }
    case "F64": {
      const at = refElementAt(p, index, 64);
      return at < 0 ? (dflt ?? 0) : refF64(buf(), at);
    }
    case "Bool": {
      if (p.kind !== PtrKind.List) return dflt ?? false;
      assertCapnp(index >= 0, "BOUNDS");
      p.assertListCompat(1, 0);
      if (index >= p.count) return dflt ?? false;
      const byte = index < 0x80000000 ? index >>> 3 : Math.floor(index / 8);
      return (buf()[p.word * 8 + byte]! & (1 << (index % 8))) !== 0;
    }
  }
}

function method(p: Ptr, g: Getter, index: number, dflt?: unknown): unknown {
  switch (g) {
    case "U8":
      return dflt === undefined ? p.listGetU8(index) : p.listGetU8(index, dflt as number);
    case "U16":
      return dflt === undefined ? p.listGetU16(index) : p.listGetU16(index, dflt as number);
    case "U32":
      return dflt === undefined ? p.listGetU32(index) : p.listGetU32(index, dflt as number);
    case "U64":
      return dflt === undefined ? p.listGetU64(index) : p.listGetU64(index, dflt as bigint);
    case "F64":
      return dflt === undefined ? p.listGetF64(index) : p.listGetF64(index, dflt as number);
    case "Bool":
      return dflt === undefined ? p.listGetBool(index) : p.listGetBool(index, dflt as boolean);
  }
}

function standalone(p: Ptr, g: Getter, index: number): unknown {
  switch (g) {
    case "U8":
      return listGetU8(p, index);
    case "U16":
      return listGetU16(p, index);
    case "U32":
      return listGetU32(p, index);
    case "U64":
      return listGetU64(p, index);
    case "F64":
      return listGetF64(p, index);
    case "Bool":
      return listGetBool(p, index);
  }
}

type Outcome = { value: unknown } | { code: string; message: string };

function outcome(f: () => unknown): Outcome {
  try {
    return { value: f() };
  } catch (e) {
    if (e instanceof CapnpError) return { code: String(e.code), message: e.message };
    if (e instanceof Error) return { code: e.name, message: e.message };
    throw e;
  }
}

function same(a: Outcome, b: Outcome): boolean {
  if ("value" in a && "value" in b) return Object.is(a.value, b.value);
  if ("code" in a && "code" in b) return a.code === b.code && a.message === b.message;
  return false;
}

/** Indices that cover the checks: negative, NaN, fractions, both ends, past the end. */
function indicesFor(count: number): number[] {
  const xs = [-1, -0.5, -0, Number.NaN, 0, 0.5, 1, 1.5, 7, 8, 9, count - 1, count - 0.5, count, count + 1];
  xs.push(2 ** 31, 2 ** 32, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY);
  for (let i = 0; i < Math.min(count, 40); i++) xs.push(i);
  return xs;
}

let mismatches: string[] = [];

function check(label: string, p: Ptr, indices = indicesFor(p.count)): void {
  for (const g of GETTERS) {
    for (const index of indices) {
      const want = outcome(() => reference(p, g, index));
      const got = outcome(() => method(p, g, index));
      if (!same(want, got)) {
        mismatches.push(`${label} ${g}[${index}]: want ${JSON.stringify(want, big)} got ${JSON.stringify(got, big)}`);
      }
      const free = outcome(() => standalone(p, g, index));
      if (!same(want, free)) {
        mismatches.push(`${label} list${g}(${index}): want ${JSON.stringify(want, big)} got ${JSON.stringify(free, big)}`);
      }
      const wantD = outcome(() => reference(p, g, index, DEFAULTS[g]));
      const gotD = outcome(() => method(p, g, index, DEFAULTS[g]));
      if (!same(wantD, gotD)) {
        mismatches.push(`${label} ${g}[${index}, dflt]: want ${JSON.stringify(wantD, big)} got ${JSON.stringify(gotD, big)}`);
      }
    }
  }
}

function big(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "number" && !Number.isFinite(v)) return String(v);
  if (v === undefined) return "undefined";
  return v;
}

function expectNoMismatch(): void {
  const found = mismatches;
  mismatches = [];
  expect(found.slice(0, 20)).toEqual([]);
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

function fillRandom(data: Uint8Array, from: number, to: number, next: () => number): void {
  for (let i = from; i < to; i++) data[i] = next() & 0xff;
}

/** Bytes of each primitive element size. Bit is handled by count. */
const PRIMS: [number, number][] = [
  [ElemSize.Void, 0],
  [ElemSize.Bit, 0],
  [ElemSize.Byte, 1],
  [ElemSize.TwoBytes, 2],
  [ElemSize.FourBytes, 4],
  [ElemSize.EightBytes, 8],
];

/** One root struct with a list of every shape, filled with random bytes. */
function buildAll(b: MessageBuilder, count: number, seed: number): void {
  const next = rng(seed);
  const root = b.initRoot(0, PRIMS.length + 6);
  let slot = 0;
  for (const [esize, bytes] of PRIMS) {
    const nbytes = esize === ElemSize.Bit ? Math.ceil(count / 8) : count * bytes;
    const items = new Uint8Array(nbytes);
    fillRandom(items, 0, nbytes, next);
    root.initPrimList(slot++, esize, count, bytes, items);
  }
  const pl = root.initPointerList(slot++, count);
  fillRandom(b.segBytes(pl.seg), pl.word * 8, (pl.word + count) * 8, next);
  for (const [dw, pw] of [
    [1, 0],
    [2, 1],
    [0, 1],
    [0, 0],
    [3, 2],
  ] as const) {
    const first = root.initCompositeList(slot++, count, dw, pw);
    fillRandom(b.segBytes(first.seg), first.word * 8, (first.word + count * (dw + pw)) * 8, next);
  }
}

function listsOf(msg: Message): Ptr[] {
  const root = msg.root("struct");
  const out: Ptr[] = [];
  for (let i = 0; i < root.pwords; i++) out.push(root.getP(i, "list"));
  return out;
}

/** The same frame at a byte offset of `shift` inside a larger buffer. */
function shifted(flat: Uint8Array, shift: number): Uint8Array {
  const buf = new Uint8Array(flat.length + shift + 8);
  buf.set(flat, shift);
  return buf.subarray(shift, shift + flat.length);
}

describe("primitive list getters keep the 0.2.7 results", () => {
  test("every shape, getter and index, single segment, aligned and shifted", () => {
    for (const count of [0, 1, 3, 9, 17, 64]) {
      const b = new MessageBuilder();
      buildAll(b, count, 0x1234 + count);
      const flat = b.toFlat();
      for (const shift of [0, 1, 2, 3, 4, 5, 6, 7]) {
        const msg = Message.viewFlat(shifted(flat, shift));
        listsOf(msg).forEach((p, i) => check(`count ${count} shift ${shift} slot ${i}`, p));
      }
    }
    expectNoMismatch();
  });

  test("multi-segment messages, including far pointers to lists", () => {
    for (const seed of [1, 2, 3]) {
      const b = new MessageBuilder({ firstWords: 2, maxSegWords: 256 });
      buildAll(b, 33, seed);
      expect(b.segmentCount).toBeGreaterThan(2);
      const flat = b.toFlat();
      for (const shift of [0, 3]) {
        const msg = Message.viewFlat(shifted(flat, shift));
        expect(msg.segmentCount).toBeGreaterThan(2);
        const lists = listsOf(msg);
        expect(new Set(lists.map((p) => p.seg)).size).toBeGreaterThan(1);
        lists.forEach((p, i) => check(`multi ${seed} shift ${shift} slot ${i}`, p));
      }
      const copied = Message.fromFlat(flat);
      listsOf(copied).forEach((p, i) => check(`multi copy ${seed} slot ${i}`, p));
    }
    expectNoMismatch();
  });

  test("wrong kinds return the default or throw the same error", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(1, 2);
    root.setU32(0, 77);
    root.initStruct(0, 1, 0).setU32(0, 5);
    const msg = Message.viewFlat(b.toFlat());
    const r = msg.root("struct");
    check("struct", r);
    check("child struct", r.getP(0));
    check("null", r.getP(1));
    check("out of range slot", r.getP(9));
    check("null ptr", Ptr.nullPtr(msg, 0, 0));
    check("cap", Ptr.cap(msg, 0, 0, 3));
    expectNoMismatch();
  });

  test("lists built by hand, including bytes past the segment end", () => {
    const b = new MessageBuilder();
    buildAll(b, 12, 99);
    const msg = Message.viewFlat(b.toFlat());
    const words = msg.segWords(0);
    for (const esize of [0, 1, 2, 3, 4, 5, 6, 7]) {
      for (const word of [0, 1, words - 2, words - 1, words, words + 3]) {
        for (const count of [0, 1, 5, 40]) {
          for (const [dw, pw] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [2, 2],
          ] as const) {
            const step = esize === ElemSize.Composite ? dw + pw : 0;
            const p = Ptr.list(msg, 0, word, esize, count, dw, pw, step);
            check(`hand esize ${esize} word ${word} count ${count} shape ${dw}/${pw}`, p);
          }
        }
      }
    }
    expectNoMismatch();
  });

  test("a list reads the current bytes after they change, and a replaced segment", () => {
    const b = new MessageBuilder();
    buildAll(b, 24, 7);
    const flat = b.toFlat();
    const buf = flat.slice();
    const msg = Message.viewFlat(buf);
    const lists = listsOf(msg);
    lists.forEach((p, i) => check(`before ${i}`, p));
    // Change every byte in place, then read the same handles again.
    for (let i = 8; i < buf.length; i++) buf[i] = (buf[i]! * 31 + 17) & 0xff;
    lists.forEach((p, i) => check(`rewritten ${i}`, p));
    // Swap in a fresh segment buffer, then shrink it to one word.
    const old = msg.segs[0]!;
    const fresh = new Uint8Array(old.data.length + 4).subarray(4);
    fillRandom(fresh, 0, fresh.length, rng(5));
    (msg.segs as SegmentView[])[0] = { data: fresh, words: old.words };
    lists.forEach((p, i) => check(`replaced ${i}`, p));
    // A signed byte view reads negative bytes, as it always has.
    const signed = new Int8Array(fresh.buffer, fresh.byteOffset, fresh.length);
    (msg.segs as SegmentView[])[0] = { data: signed as unknown as Uint8Array, words: old.words };
    lists.forEach((p, i) => check(`signed ${i}`, p));
    (msg.segs as SegmentView[])[0] = { data: new Uint8Array(8), words: 1 };
    lists.forEach((p, i) => check(`shrunk ${i}`, p));
    expectNoMismatch();
  });

  test("a detached segment buffer, before and after the first read", () => {
    const b = new MessageBuilder();
    buildAll(b, 12, 3);
    const flat = b.toFlat();
    for (const readFirst of [false, true]) {
      const msg = Message.viewFlat(flat.slice());
      const lists = [
        ...listsOf(msg),
        ...[ElemSize.TwoBytes, ElemSize.FourBytes, ElemSize.EightBytes].map((esize) =>
          Ptr.list(msg, 0, 0, esize, 3, 0, 0, 0),
        ),
      ];
      if (readFirst) lists.forEach((p, i) => check(`before detach ${i}`, p));
      structuredClone(msg.segs[0]!.data.buffer, { transfer: [msg.segs[0]!.data.buffer as ArrayBuffer] });
      lists.forEach((p, i) => check(`detached, read first ${readFirst}, list ${i}`, p));
    }
    expectNoMismatch();
  });

  test("segment data of another element type that reports the Uint8Array tag", () => {
    class Tagged extends Int8Array {
      override get [Symbol.toStringTag](): "Int8Array" {
        return "Uint8Array" as "Int8Array";
      }
    }
    const b = new MessageBuilder();
    buildAll(b, 12, 4);
    const msg = Message.viewFlat(b.toFlat());
    const lists = listsOf(msg);
    const old = msg.segs[0]!;
    const data = new Tagged(old.data.length);
    fillRandom(data as unknown as Uint8Array, 0, data.length, rng(9));
    (msg.segs as SegmentView[])[0] = { data: data as unknown as Uint8Array, words: old.words };
    for (let round = 0; round < 2; round++) lists.forEach((p, i) => check(`tagged ${round} ${i}`, p));
    expectNoMismatch();
  });

  test.skipIf(typeof (SharedArrayBuffer.prototype as { grow?: unknown }).grow !== "function")(
    "a growable shared buffer that grows after a read",
    () => {
      const sab = new (SharedArrayBuffer as unknown as new (n: number, o: { maxByteLength: number }) => SharedArrayBuffer)(
        16,
        { maxByteLength: 64 },
      );
      const data = new Uint8Array(sab);
      const msg = Message.fromSegments([{ data, words: 2 }]);
      const short = Ptr.list(msg, 0, 1, ElemSize.EightBytes, 1, 0, 0, 0);
      data[8] = 11;
      check("growable before", short);
      (sab as SharedArrayBuffer & { grow(n: number): void }).grow(40);
      data[16] = 22;
      data[32] = 33;
      (msg.segs as SegmentView[])[0] = { data, words: 5 };
      check("growable after", Ptr.list(msg, 0, 1, ElemSize.EightBytes, 4, 0, 0, 0));
      expectNoMismatch();
    },
  );

  test("a Uint8Array subclass that reports another buffer or offset", () => {
    const b = new MessageBuilder();
    buildAll(b, 12, 6);
    const msg = Message.viewFlat(b.toFlat());
    const lists = listsOf(msg);
    const old = msg.segs[0]!;
    const decoy = new Uint8Array(old.data.length + 64).fill(0x5a);
    class OtherBuffer extends Uint8Array {
      override get buffer(): ArrayBuffer {
        return decoy.buffer;
      }
    }
    class OtherOffset extends Uint8Array {
      override get byteOffset(): number {
        return 8;
      }
    }
    for (const Kind of [OtherBuffer, OtherOffset]) {
      const data = new Kind(old.data.length);
      data.set(old.data);
      (msg.segs as SegmentView[])[0] = { data, words: old.words };
      for (let round = 0; round < 2; round++) lists.forEach((p, i) => check(`${Kind.name} ${round} ${i}`, p));
    }
    expectNoMismatch();
  });

  test("a builder that grows its segment after a list was read", () => {
    const b = new MessageBuilder({ forceSingle: true, firstWords: 4 });
    const root = b.initRoot(0, 2);
    const slot = root.initPrimList(0, ElemSize.FourBytes, 6, 4, new Uint8Array(24).fill(0x11));
    const view = (): Message =>
      Message.fromSegments(b.segs.map((s) => ({ data: s.data, words: s.words })));
    const msg = view();
    const list = msg.root("struct").getP(0, "list");
    check("builder before", list);
    const before = b.segBytes(0);
    root.initPrimList(1, ElemSize.EightBytes, 300, 8, new Uint8Array(2400).fill(0x22));
    expect(b.segBytes(0)).not.toBe(before);
    b.segBytes(0).fill(0x33, slot.word * 8, slot.word * 8 + 24);
    check("builder after grow, old view", list);
    const again = view().root("struct").getP(0, "list");
    check("builder after grow, new view", again);
    expect(again.listGetU32(0)).toBe(0x33333333);
    expect(list.listGetU32(0)).toBe(0x11111111);
    expectNoMismatch();
  });

  test("an index that is not a number gets the 0.2.7 value, error and valueOf calls", () => {
    const b = new MessageBuilder();
    buildAll(b, 12, 7);
    const msg = Message.viewFlat(b.toFlat());
    const odd: unknown[] = [-1n, 0n, 1n, 100n, "1", "x", null, undefined, true, [1], new Number(2)];
    listsOf(msg).forEach((p, i) => check(`non-number ${i}`, p, odd as number[]));
    for (const p of listsOf(msg)) {
      for (const g of GETTERS) {
        let calls = [0, 0];
        const counted = (k: number) => ({
          valueOf: () => {
            calls[k]!++;
            return 1;
          },
        });
        const want = outcome(() => reference(p, g, counted(0) as unknown as number));
        const got = outcome(() => method(p, g, counted(1) as unknown as number));
        if (!same(want, got) || calls[0] !== calls[1]) {
          mismatches.push(`${g} valueOf: want ${JSON.stringify(want, big)} x${calls[0]} got ${JSON.stringify(got, big)} x${calls[1]}`);
        }
        calls = [0, 0];
      }
    }
    expectNoMismatch();
  });

  test("a Uint8Array subclass whose length stays the same after a detach", () => {
    class StaleLength extends Uint8Array {
      override get length(): number {
        return this.byteLength === 0 ? stale : super.length;
      }
    }
    const b = new MessageBuilder();
    buildAll(b, 12, 8);
    const flat = b.toFlat();
    const stale = flat.length;
    for (const readFirst of [false, true]) {
      const msg = Message.viewFlat(flat.slice());
      const old = msg.segs[0]!;
      const data = new StaleLength(old.data.buffer as ArrayBuffer, old.data.byteOffset, old.data.byteLength);
      (msg.segs as SegmentView[])[0] = { data, words: old.words };
      const lists = listsOf(msg);
      if (readFirst) lists.forEach((p, i) => check(`stale length before ${i}`, p));
      structuredClone(data.buffer, { transfer: [data.buffer as ArrayBuffer] });
      lists.forEach((p, i) => check(`stale length, read first ${readFirst}, list ${i}`, p));
    }
    expectNoMismatch();
  });

  test("a SCHEMA mismatch throws on every call, not only the first", () => {
    const b = new MessageBuilder();
    b.initRoot(0, 1).initPrimList(0, ElemSize.Byte, 4, 1, new Uint8Array([1, 2, 3, 4]));
    const list = Message.viewFlat(b.toFlat()).root("struct").getP(0, "list");
    for (let round = 0; round < 3; round++) {
      expect(list.listGetU8(1)).toBe(2);
      expect(() => list.listGetU32(1)).toThrow(CapnpError);
      expect(() => list.listGetU32(100)).toThrow("incompatible element type");
      expect(() => list.listGetU64(-1)).toThrow(CapnpError);
      expect(outcome(() => list.listGetU64(-1))).toEqual({ code: "BOUNDS", message: "BOUNDS" });
      expect(list.listGetBool(0)).toBe(true);
    }
  });
});
