/**
 * Generated `getXLen` and `getXAt` readers give the values and errors of the
 * Cap'n Proto C++ 1.6.1 generated `List<T>::Reader`, strict and recovering.
 * fixtures/list-readers-161.txt is the output of list-readers-oracle.c++ for
 * the message on its first line, the message of every field set in
 * list-builders.test.ts, and for that message with one list pointer replaced
 * by another.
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

const lines = readFileSync(join(here, "fixtures", "list-readers-161.txt"), "utf8")
  .trimEnd()
  .split("\n");
const base = new Uint8Array(Buffer.from(lines[0]!.split(" ")[1]!, "hex"));
const cases = lines.slice(1).map((line) => {
  const [name, field, mode] = line.split(" ", 3) as [string, string, string];
  return { name, field, mode, expected: line.slice(name.length + field.length + mode.length + 3) };
});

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

function read(bytes: Uint8Array, field: string, mode: string): string {
  const [, fmt] = FIELDS[field]!;
  const X = field[0]!.toUpperCase() + field.slice(1);
  const seen: string[] = [];
  let res: string;
  try {
    const onRecoverable = (e: { description: string }) => seen.push(e.description);
    const root = Message.fromFlat(bytes, mode === "recover" ? { onRecoverable } : undefined).root(
      "struct",
    );
    const n: number = gen[`Root_get${X}Len`](root);
    const items: string[] = [];
    for (let i = 0; i < n; i++) items.push(fmt(gen[`Root_get${X}At`](root, i)));
    res = `n=${n} [${items.join(",")}]`;
  } catch (e) {
    const err = e as { description?: string; message: string };
    res = `err:${err.description ?? err.message}`;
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

  test("the raw pointer getter is unchanged", () => {
    expect(source).toContain("export function Root_getI32s(ptr: Ptr): Ptr {");
  });
});
