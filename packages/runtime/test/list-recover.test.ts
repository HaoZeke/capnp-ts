/**
 * Schema mismatches and malformed pointers in lists and blobs, strict and
 * recovering, against Cap'n Proto C++ 1.6.1.
 *
 * golden/list-recover-161.txt comes from list-recover-oracle.c++ (build steps
 * at its top). Each case is a `Holder` root of list-recover.capnp whose
 * fields hold a list of another element size, a pointer of another kind, a
 * Text without its NUL, a pointer out of bounds, a far pointer to a missing
 * segment or a bad inline composite tag. C++ reads every field through the
 * generated reader, once without an exception callback and once with one
 * that records each recoverable error. Strict reads throw the error.
 * Recovering reads report it and go on with the field default: an empty
 * list, the schema default list or text, or a default element.
 *
 *   capnp compile -o- list-recover.capnp > golden/list-recover.cgr.bin
 *
 * capnp-ts reads the same fields through the dynamic API and through the
 * `Ptr` getters with the element size of each list, with `onRecoverable`
 * set for the recovering reads.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type DynamicStructReader,
  ElemSize,
  Message,
  MessageBuilder,
  type Ptr,
  SchemaLoader,
  listCopyU32,
  listGetU32,
  listViewU32,
  readDynamicRoot,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const loader = SchemaLoader.fromCgr(
  new Uint8Array(readFileSync(join(here, "golden", "list-recover.cgr.bin"))),
);
const holder = loader.resolveStruct("Holder");
const golden = readFileSync(join(here, "golden", "list-recover-161.txt"), "utf8");

const FIELDS = ["u32", "u32d", "texts", "name", "inner", "elems", "root-as-u32"] as const;
type Field = (typeof FIELDS)[number];

/** A case of the oracle file, with the C++ `ReaderOptions` it was read with. */
type Case = { name: string; hex: string; traversalWords?: number; depthLimit?: number };
const cases: Case[] = [];
const expected = new Map<string, string>();
for (const line of golden.split("\n")) {
  if (line === "") continue;
  if (line.startsWith("case ")) {
    const [, name, hex, ...opts] = line.split(" ");
    const c: Case = { name: name!, hex: hex! };
    for (const opt of opts) {
      const [key, value] = opt.split("=");
      if (key === "traversal") c.traversalWords = Number(value);
      if (key === "nesting") c.depthLimit = Number(value);
    }
    cases.push(c);
    continue;
  }
  const colon = line.indexOf(": ");
  expected.set(line.slice(0, colon), line.slice(colon + 2));
}

function segment(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** One-segment stream framing around the segment `hex`. */
function flatOf(hex: string): Uint8Array {
  const seg = segment(hex);
  const flat = new Uint8Array(8 + seg.length);
  new DataView(flat.buffer).setUint32(4, seg.length / 8, true);
  flat.set(seg, 8);
  return flat;
}

function hexOf(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const utf8 = new TextEncoder();

// The oracle prints descriptions with printf("%s"), which stops at a NUL.
function cut(description: string): string {
  const nul = description.indexOf("\0");
  return nul < 0 ? description : description.slice(0, nul);
}

/** The `[7, 8]` default of `Holder.u32d`, in a message of its own as a generated module has it. */
function u32dDefault(): Ptr {
  const b = new MessageBuilder();
  const data = new Uint8Array([7, 0, 0, 0, 8, 0, 0, 0]);
  b.initRoot(0, 1).initPrimList(0, ElemSize.FourBytes, 2, 4, data);
  return Message.fromFlat(b.toFlat()).root().getP(0, "list");
}
const U32D_DEFAULT = u32dDefault();

type Reader = (msg: Message, field: Field) => string;

function u32Items(n: number, get: (i: number) => number): string {
  let s = `${n}:`;
  for (let i = 0; i < n; i++) s += `${get(i)},`;
  return s;
}

const dynamicReader: Reader = (msg, field) => {
  if (field === "root-as-u32") {
    const l = msg.root("list", ElemSize.FourBytes);
    return u32Items(l.listLen(), (i) => l.listGetU32(i));
  }
  const h: DynamicStructReader = readDynamicRoot(msg, holder);
  const v = h.get(field);
  switch (field) {
    case "u32":
    case "u32d": {
      const l = v.asList();
      return u32Items(l.size(), (i) => Number(l.get(i).asBigInt()));
    }
    case "texts": {
      const l = v.asList();
      let s = `${l.size()}:`;
      for (let i = 0; i < l.size(); i++) s += `t${hexOf(l.get(i).asTextBytes())},`;
      return s;
    }
    case "name":
      return `t${hexOf(v.asTextBytes())}`;
    case "inner": {
      const l = v.asList();
      let s = `${l.size()}:`;
      for (let i = 0; i < l.size(); i++) {
        const inner = l.get(i).asList();
        s += "[";
        for (let j = 0; j < inner.size(); j++) s += `${inner.get(j).asBigInt()},`;
        s += "],";
      }
      return s;
    }
    case "elems": {
      const l = v.asList();
      let s = `${l.size()}:`;
      for (let i = 0; i < l.size(); i++) {
        const e = l.get(i).asStruct();
        s += `(${e.get("a").asBigInt()},t${hexOf(e.get("t").asTextBytes())}),`;
      }
      return s;
    }
  }
};

const ptrReader: Reader = (msg, field) => {
  if (field === "root-as-u32") {
    const l = msg.root("list", ElemSize.FourBytes);
    return u32Items(l.listLen(), (i) => l.listGetU32(i));
  }
  const root = msg.root();
  switch (field) {
    case "u32": {
      const l = root.readListPointer(0, null, ElemSize.FourBytes);
      return u32Items(l.listLen(), (i) => l.listGetU32(i));
    }
    case "u32d": {
      const l = root.readListPointer(1, U32D_DEFAULT, ElemSize.FourBytes);
      return u32Items(l.listLen(), (i) => l.listGetU32(i));
    }
    case "texts": {
      const l = root.getP(2, "list", ElemSize.Pointer);
      let s = `${l.listLen()}:`;
      for (let i = 0; i < l.listLen(); i++) s += `t${hexOf(utf8.encode(l.listGetText(i)))},`;
      return s;
    }
    case "name":
      return `t${hexOf(utf8.encode(root.getText(3, "dflt")))}`;
    case "inner": {
      const l = root.readListPointer(4, null, ElemSize.Pointer);
      let s = `${l.listLen()}:`;
      for (let i = 0; i < l.listLen(); i++) {
        const inner = l.listGetPointerElement(i, "list", ElemSize.Byte);
        s += "[";
        for (let j = 0; j < inner.listLen(); j++) s += `${inner.listGetU8(j)},`;
        s += "],";
      }
      return s;
    }
    case "elems": {
      const l = root.readListPointer(5, null, ElemSize.Composite);
      let s = `${l.listLen()}:`;
      for (let i = 0; i < l.listLen(); i++) {
        const e = l.listGetStruct(i);
        s += `(${e.getU32(0)},t${hexOf(utf8.encode(e.getText(0)))}),`;
      }
      return s;
    }
  }
};

/** The oracle's line for `field`: the value or `err <description>`, then the records. */
function run(c: Case, recover: boolean, read: Reader, field: Field): string {
  const msg = Message.fromFlat(flatOf(c.hex), { traversalWords: c.traversalWords, depthLimit: c.depthLimit });
  const seen: string[] = [];
  if (recover) msg.onRecoverable = (e) => seen.push(e.description);
  let out: string;
  try {
    out = read(msg, field);
  } catch (e) {
    out = `err ${cut((e as Error).message)}`;
  }
  if (seen.length > 0) out += ` rec ${seen.map((d) => `[${cut(d)}]`).join(" ")}`;
  return out;
}

describe("list schema mismatches like capnp 1.6.1", () => {
  test("the oracle file has every case", () => {
    expect(cases.length).toBe(45);
    expect(expected.size).toBe(45 * 2 * FIELDS.length);
  });

  for (const c of cases) {
    const { name } = c;
    for (const mode of ["strict", "recover"] as const) {
      for (const [path, read] of [
        ["dynamic", dynamicReader],
        ["Ptr", ptrReader],
      ] as const) {
        test(`${name} ${mode} through the ${path} getters`, () => {
          for (const field of FIELDS) {
            const want = expected.get(`${name} ${mode} ${field}`);
            expect(`${field}: ${run(c, mode === "recover", read, field)}`).toBe(`${field}: ${want}`);
          }
        });
      }
    }
  }
});

describe("element size checks on an untyped list", () => {
  // Case u32-empty-u16 of the oracle file: List(UInt16) of 0 where List(UInt32) is expected.
  const emptyU16 = cases.find((c) => c.name === "u32-empty-u16")!;
  const want = expected.get("u32-empty-u16 strict u32")!.slice("err ".length);

  test("a typed open reports an empty list of an incompatible size", () => {
    const msg = Message.fromFlat(flatOf(emptyU16.hex));
    expect(() => msg.root().getP(0, "list", ElemSize.FourBytes)).toThrow(want);
    expect(() => msg.root().readListPointer(0, null, ElemSize.FourBytes)).toThrow(want);
    expect(() => listViewU32(msg.root().getP(0, "list"))).toThrow(want);
  });

  test("a per-element getter reports to onRecoverable and returns its default", () => {
    const two = cases.find((c) => c.name === "u32-two-u16")!;
    const msg = Message.fromFlat(flatOf(two.hex));
    const seen: string[] = [];
    msg.onRecoverable = (e) => seen.push(e.description);
    const l = msg.root().getP(0, "list");
    expect(l.listLen()).toBe(2);
    expect(l.listGetU32(0, 9)).toBe(9);
    expect(listViewU32(l).length).toBe(0);
    expect(l.listCopyU32(new Uint32Array(2))).toBe(0);
    expect(seen).toEqual([want, want, want]);
  });

  test("an element size that is not an ElemSize is refused", () => {
    const msg = Message.fromFlat(flatOf(emptyU16.hex));
    expect(() => msg.root().getP(0, "list", 8)).toThrow("element size 8 is not an ElemSize");
    expect(() => msg.root().getP(0, "list", 1.5)).toThrow("element size 1.5 is not an ElemSize");
  });
});

describe("a malformed list pointer on every list read path", () => {
  // Cases of the oracle file whose fault sits in the pointer of `field`.
  const faults: [name: string, field: "u32" | "elems"][] = [
    ["u32-far-missing", "u32"],
    ["u32-far-oob", "u32"],
    ["u32-dfar-missing", "u32"],
    ["u32-dfar-pad", "u32"],
    ...[1, 2, 4, 5, 6, 7].map((e): [string, "u32"] => [`u32-oob-e${e}`, "u32"]),
    ["elems-overrun", "elems"],
    ["elems-tag-list", "elems"],
    ["elems-oob", "elems"],
    ["nest1", "u32"],
    ["trav-u32", "u32"],
    ["trav-void", "u32"],
    ["trav-far", "u32"],
    ["trav-dfar", "u32"],
    ["trav-zero-structs", "elems"],
    ["trav-composite", "elems"],
  ];
  const paths: [string, (root: Ptr, index: number, size: number) => number][] = [
    ["getP", (r, i) => r.getP(i, "list").listLen()],
    ["typed getP", (r, i, size) => r.getP(i, "list", size).listLen()],
    ["readListPointer", (r, i, size) => r.readListPointer(i, null, size).listLen()],
    ["listGetU32", (r, i) => listGetU32(r.getP(i, "list"), 0, 9)],
    ["listViewU32", (r, i) => listViewU32(r.getP(i, "list")).length],
    ["listCopyU32", (r, i) => listCopyU32(r.getP(i, "list"), new Uint32Array(4))],
  ];
  for (const [name, field] of faults) {
    const c = cases.find((x) => x.name === name)!;
    const strict = expected.get(`${name} strict ${field}`)!;
    const recover = expected.get(`${name} recover ${field}`)!;
    const index = field === "u32" ? 0 : 5;
    const size = field === "u32" ? ElemSize.FourBytes : ElemSize.Composite;
    for (const [path, read] of paths) {
      if (field === "elems" && path.startsWith("list")) continue;
      test(`${name} through ${path}`, () => {
        const opts = { traversalWords: c.traversalWords, depthLimit: c.depthLimit };
        expect(() => read(Message.fromFlat(flatOf(c.hex), opts).root(), index, size)).toThrow(
          cut(strict.slice("err ".length)),
        );
        const msg = Message.fromFlat(flatOf(c.hex), opts);
        const seen: string[] = [];
        msg.onRecoverable = (e) => seen.push(`[${cut(e.description)}]`);
        const value = read(msg.root(), index, size);
        expect(value).toBe(path === "listGetU32" ? 9 : 0);
        expect(`0: rec ${seen.join(" ")}`).toBe(recover);
      });
    }
  }

  test("a malformed element of a list of lists reads as an empty list", () => {
    const c = cases.find((x) => x.name === "inner-elem-oob")!;
    const msg = Message.fromFlat(flatOf(c.hex));
    const seen: string[] = [];
    msg.onRecoverable = (e) => seen.push(`[${cut(e.description)}]`);
    const outer = msg.root().getP(4, "list", ElemSize.Pointer);
    expect(outer.listGetPointerElement(0, "list").listLen()).toBe(0);
    expect(outer.listGetPointerElement(0, "list", ElemSize.Byte).listLen()).toBe(0);
    const rec = expected.get("inner-elem-oob recover inner")!;
    expect(`1:[], rec ${seen[0]}`).toBe(rec);
    expect(seen.length).toBe(2);
  });
});

describe("repeated recovering reads of an amplified list", () => {
  // The trav-void message with 2^29 - 1 elements in its List(Void). Each
  // read asks for more words than the limit leaves, so it charges nothing.
  const base = cases.find((c) => c.name === "trav-void")!.hex;
  const flat = flatOf(base.replace("401f0000", "f8ffffff"));
  const READS = 100_000;

  for (const [path, open] of [
    ["Ptr", (msg: Message) => {
      const root = msg.root();
      return () => root.getP(0, "list", ElemSize.FourBytes).listLen();
    }],
    ["dynamic", (msg: Message) => {
      const root = readDynamicRoot(msg, holder);
      return () => root.get("u32").asList().size();
    }],
  ] as const) {
    test(`${READS} reads through the ${path} getters stay bounded`, () => {
      const msg = Message.fromFlat(flat, { traversalWords: 1000 });
      let records = 0;
      msg.onRecoverable = () => {
        records++;
      };
      const read = open(msg);
      const left = msg.remainingTraversal();
      Bun.gc(true);
      const heap = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      for (let i = 0; i < READS; i++) expect(read()).toBe(0);
      const ms = performance.now() - t0;
      Bun.gc(true);
      expect(records).toBe(2 * READS);
      expect(msg.remainingTraversal()).toBe(left);
      expect(ms).toBeLessThan(5000);
      expect(process.memoryUsage().heapUsed - heap).toBeLessThan(16 * 1024 * 1024);
    });
  }
});
