/**
 * Generated `getXLen` and `getXAt` readers give the values and errors of the
 * Cap'n Proto C++ 1.6.1 generated `List<T>::Reader`, strict and recovering.
 * fixtures/list-readers-161.txt is the output of list-readers-oracle.c++ for
 * the message on its first line, the message of every field set in
 * list-builders.test.ts, and for that message with one list pointer replaced
 * by another. fixtures/list-readers-once-161.txt is its output with each list
 * opened once, which the generated `getXReader` readers follow.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import { Message } from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "list-readers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

const ast = await walkCgr(
  new Uint8Array(readFileSync(join(here, "fixtures", "list-builders.cgr.bin"))),
);
const source = emitModuleSource(ast, ast.requestedFiles[0]!.filename, ast.requestedFiles[0]!.id);
const outFile = join(outDir, "list-builders.ts");
writeFileSync(outFile, source, "utf8");
const gen = (await import(outFile)) as Gen;

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const f32 = new Float32Array(1);
const f32Bits = new Uint32Array(f32.buffer);
const f64 = new Float64Array(1);
const f64Bits = new BigUint64Array(f64.buffer);

/** Pointer index and C++ element format of each field the oracle reads. */
const FIELDS: Record<string, [number, (v: unknown) => string]> = {
  voids: [0, () => "v"],
  bools: [1, (v) => (v ? "1" : "0")],
  i8s: [2, String],
  u16s: [3, String],
  i32s: [4, String],
  u64s: [5, String],
  f32s: [6, (v) => {
    if (Number.isNaN(v)) return "nan";
    f32[0] = v as number;
    return f32Bits[0]!.toString(16).padStart(8, "0");
  }],
  f64s: [7, (v) => {
    if (Number.isNaN(v)) return "nan";
    f64[0] = v as number;
    return f64Bits[0]!.toString(16).padStart(16, "0");
  }],
  colors: [8, String],
  blobs: [10, (v) => `d${hex(v as Uint8Array)}`],
  ints: [13, String],
};

/** Fields the oracle reads only with each list opened once, read through the `Reader` getters. */
const ONCE_FIELDS: Record<string, [number, string, (v: unknown) => string]> = {
  texts: [9, "BytesReader", (v) => `t${hex(v as Uint8Array)}`],
  nested: [11, "Reader", (v) => `[${[...(v as Iterable<number>)].join(";")}]`],
};

function oracleCases(file: string) {
  const lines = readFileSync(join(here, "fixtures", file), "utf8").trimEnd().split("\n");
  const cases = lines.slice(1).map((line) => {
    const [name, field, mode] = line.split(" ", 3) as [string, string, string];
    return { name, field, mode, expected: line.slice(name.length + field.length + mode.length + 3) };
  });
  return { base: new Uint8Array(Buffer.from(lines[0]!.split(" ")[1]!, "hex")), cases };
}

const { base, cases } = oracleCases("list-readers-161.txt");
const once = oracleCases("list-readers-once-161.txt");

/** The base message with pointer `to` replaced by pointer `from`, as the oracle does. */
function swapped(to: number, from: number): Uint8Array {
  const bytes = base.slice();
  const view = new DataView(bytes.buffer);
  const rootOff = view.getInt32(8, true) >> 2;
  const ptrs = 2 + rootOff + view.getUint16(12, true);
  const lo = view.getUint32((ptrs + from) * 8, true);
  const hi = view.getUint32((ptrs + from) * 8 + 4, true);
  let w = lo;
  if ((lo !== 0 || hi !== 0) && (lo & 3) !== 2) {
    w = ((((lo | 0) >> 2) + from - to) << 2) | (lo & 3);
  }
  view.setUint32((ptrs + to) * 8, w >>> 0, true);
  view.setUint32((ptrs + to) * 8 + 4, hi, true);
  return bytes;
}

/** A NUL in an error description, written as the oracle writes it. */
const nul = (text: string) => text.replaceAll("\0", "\\0");

function read(bytes: Uint8Array, field: string, mode: string, opened = false): string {
  const fmt = opened && field in ONCE_FIELDS ? ONCE_FIELDS[field]![2] : FIELDS[field]![1];
  const X = field[0]!.toUpperCase() + field.slice(1);
  const seen: string[] = [];
  let res: string;
  try {
    const onRecoverable = (e: { description: string }) => seen.push(nul(e.description));
    const root = Message.fromFlat(bytes, mode === "recover" ? { onRecoverable } : undefined).root(
      "struct",
    );
    const items: string[] = [];
    let n: number;
    if (opened) {
      const list = gen[`Root_get${X}${ONCE_FIELDS[field]?.[1] ?? "Reader"}`](root);
      n = list.length;
      for (let i = 0; i < n; i++) items.push(fmt(list.get(i)));
    } else {
      n = gen[`Root_get${X}Len`](root);
      for (let i = 0; i < n; i++) items.push(fmt(gen[`Root_get${X}At`](root, i)));
    }
    res = `n=${n} [${items.join(",")}]`;
  } catch (e) {
    const err = e as { description?: string; message: string };
    res = `err:${nul(err.description ?? err.message)}`;
  }
  return mode === "recover" ? `${res} rec=[${seen.join("|")}]` : res;
}

describe("generated list readers match C++ 1.6.1", () => {
  test("the oracle covers every case", () => {
    expect(cases.length).toBe(330);
  });

  test("every list field of the message, strict and recovering", () => {
    for (const c of cases.filter((c) => c.name === "base")) {
      expect(`${c.name} ${c.field} ${c.mode} ${read(base, c.field, c.mode)}`).toBe(
        `${c.name} ${c.field} ${c.mode} ${c.expected}`,
      );
    }
  });

  test("every list field holding another field's pointer, strict and recovering", () => {
    for (const c of cases.filter((c) => c.name !== "base")) {
      const [to, from] = c.name.split("<").map(Number) as [number, number];
      expect(FIELDS[c.field]![0]).toBe(to);
      expect(`${c.name} ${c.field} ${c.mode} ${read(swapped(to, from), c.field, c.mode)}`).toBe(
        `${c.name} ${c.field} ${c.mode} ${c.expected}`,
      );
    }
  });

  test("element types follow the runtime: bigint for 64-bit, a copy for Data", () => {
    const root = Message.fromFlat(base).root("struct");
    expect(gen.Root_getU64sAt(root, 0)).toBe(18446744073709551615n);
    expect(gen.Root_getBoolsAt(root, 1)).toBe(false);
    expect(gen.Root_getVoidsAt(root, 2)).toBeUndefined();
    const blob = gen.Root_getBlobsAt(root, 0) as Uint8Array;
    expect([...blob]).toEqual([1, 2]);
    blob[0] = 9;
    expect([...gen.Root_getBlobsAt(root, 0)]).toEqual([1, 2]);
  });

  test("a list read through one getXReader reports a mismatch once, as one C++ List<T>::Reader", () => {
    expect(once.base).toEqual(base);
    expect(once.cases.length).toBe(390);
    const got = once.cases.map((c) => {
      const bytes = c.name === "base" ? base : swapped(...(c.name.split("<").map(Number) as [number, number]));
      return `${c.name} ${c.field} ${c.mode} ${read(bytes, c.field, c.mode, true)}`;
    });
    expect(got).toEqual(once.cases.map((c) => `${c.name} ${c.field} ${c.mode} ${c.expected}`));
  });

  test("the typed reader of a nested list and the Text reader agree with the element getters", () => {
    const root = Message.fromFlat(base).root("struct");
    const nested = gen.Root_getNestedAtReader(root, 0);
    expect([...nested]).toEqual([1, -2]);
    expect(nested.size()).toBe(2);
    expect([...gen.Root_getNestedReader(root)].map((l) => [...l])).toEqual([[1, -2], [], [3]]);
    expect([...gen.Root_getTextsReader(root)]).toEqual(["ab", ""]);
    expect(() => gen.Root_getNestedAtReader(root, 3)).toThrow();
  });

  test("the raw pointer getter is unchanged", () => {
    expect(source).toContain("export function Root_getI32s(ptr: Ptr): Ptr {");
  });
});
