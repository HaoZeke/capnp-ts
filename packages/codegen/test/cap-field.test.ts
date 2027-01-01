/**
 * The generated `Reader` getters of `Capability` fields and List(Capability)
 * elements read the pointer word as a capability, like the Cap'n Proto C++
 * 1.6.1 generated getters, which read `Capability` the same way as an
 * interface type. The cases are those of fixtures/cap-field-161.txt, the
 * output of cap-field-oracle.c++.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import { CapabilityReader, CapnpError, Message } from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
const scratch = join(here, "..", "..", "..", ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "cap-field-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

const ast = await walkCgr(new Uint8Array(readFileSync(join(fixtures, "cap-field.cgr.bin"))));
const source = emitModuleSource(ast, ast.requestedFiles[0]!.filename, ast.requestedFiles[0]!.id);
const outFile = join(outDir, "cap-field.ts");
writeFileSync(outFile, source, "utf8");
const gen = (await import(outFile)) as Gen;

const setups = new Map<string, { capTable: number; segment: Uint8Array }>();
const expected: string[] = [];
for (const line of readFileSync(join(fixtures, "cap-field-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") {
    setups.set(cols[1]!, { capTable: Number(cols[2]), segment: new Uint8Array(Buffer.from(cols[3]!, "hex")) });
  } else {
    expected.push(cols.slice(1).join("\t"));
  }
}

function describeCap(c: CapabilityReader): string {
  expect(c).toBeInstanceOf(CapabilityReader);
  if (c.isNull) return "cap(null)";
  return c.index === null ? "cap(broken)" : `cap(${c.index})`;
}

function stepValue(root: unknown, step: string): string {
  if (step === "cp") return describeCap(gen.S_getCpReader(root));
  if (step === "i") return describeCap(gen.S_getIReader(root));
  return describeCap(gen.S_getLcpAtReader(root, 0));
}

function run(kase: string, mode: string, step: string): string {
  const setup = setups.get(kase)!;
  const msg = Message.fromSegments([setup.segment]);
  msg.capSlots = Array.from({ length: setup.capTable }, () => ({}));
  const recs: string[] = [];
  if (mode === "rec") msg.onRecoverable = (e) => recs.push(`REC\t${e.description}`);
  let out: string;
  try {
    out = `OK\t${stepValue(msg.root(), step)}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${(e as Error).message}`;
  }
  return [`${kase}\t${mode}\t${step}\t${out}`, ...recs].join("\t");
}

describe("generated Capability readers match C++ 1.6.1", () => {
  test("a Capability field and a List(Capability) element read the word as a capability", () => {
    const got = expected.map((line) => {
      const [kase, mode, step] = line.split("\t");
      return run(kase!, mode!, step!);
    });
    expect(got).toEqual(expected);
    expect(got.length).toBe(54);
  });

  test("the getters that return a Ptr are unchanged", () => {
    expect(source).toContain("export function S_getCp(ptr: Ptr): CapnpCapability {");
  });
});
