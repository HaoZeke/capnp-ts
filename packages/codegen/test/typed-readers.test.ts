/**
 * The generated `Reader` getters of capability, AnyPointer and capability
 * list fields read like the Cap'n Proto C++ 1.6.1 generated getters, strict
 * and recovering. The cases are those of
 * packages/runtime/test/golden/list-elements-161.txt, the output of
 * packages/runtime/test/list-elements-oracle.c++, read here through a module
 * generated for list-elements.capnp. `la` is an AnyPointer field read as
 * List(AnyPointer), whose elements are what a generated List(AnyPointer)
 * reader returns.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import {
  AnyPointerReader,
  CapabilityReader,
  CapnpError,
  ElemSize,
  ListReader,
  Message,
  PtrKind,
} from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const golden = join(repoRoot, "packages", "runtime", "test", "golden");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "typed-readers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

const ast = await walkCgr(new Uint8Array(readFileSync(join(golden, "list-elements.cgr.bin"))));
const source = emitModuleSource(ast, ast.requestedFiles[0]!.filename, ast.requestedFiles[0]!.id);
const outFile = join(outDir, "list-elements.ts");
writeFileSync(outFile, source, "utf8");
const gen = (await import(outFile)) as Gen;

interface Setup {
  nesting: number;
  capTable: number;
  segments: Uint8Array[];
}

const setups = new Map<string, Setup>();
const expected: string[] = [];
for (const line of readFileSync(join(golden, "list-elements-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") {
    setups.set(cols[1]!, {
      nesting: Number(cols[2]),
      capTable: Number(cols[3]),
      segments: cols
        .slice(4)
        .map((hex) => (hex === "-" ? new Uint8Array(0) : new Uint8Array(Buffer.from(hex, "hex")))),
    });
  } else {
    expected.push(cols.slice(1).join("\t"));
  }
}

const TYPE_NAME: Record<number, string> = {
  [PtrKind.Null]: "null",
  [PtrKind.Struct]: "struct",
  [PtrKind.List]: "list",
  [PtrKind.Cap]: "cap",
};

function describeCap(c: CapabilityReader): string {
  expect(c).toBeInstanceOf(CapabilityReader);
  if (c.isNull) return "cap(null)";
  return c.index === null ? "cap(broken)" : `cap(${c.index})`;
}

function stepValue(root: unknown, step: string): string {
  if (step.startsWith("li")) return describeCap(gen.Holder_getLiAtReader(root, Number(step.slice(2))));
  if (step.startsWith("lc")) {
    return describeCap(gen.CapHolder_getIReader(gen.Holder_getLcAt(root, Number(step.slice(2)))));
  }
  const elem = step.startsWith("la0");
  const list = () =>
    new ListReader(
      (gen.Holder_getLaReader(root) as AnyPointerReader).getAsList(ElemSize.Pointer),
      (l, i) => new AnyPointerReader(l, i),
    );
  const any = (): AnyPointerReader => (elem ? list().get(0) : gen.Holder_getAReader(root));
  const op = step.slice(elem ? 3 : 1);
  switch (op) {
    case "":
      any();
      return "any";
    case "-type":
      return TYPE_NAME[any().getPointerType()]!;
    case "-has":
      return String(gen.Holder_hasA(root));
    case "-as": {
      const a = any();
      const type = a.getPointerType();
      if (type === PtrKind.Struct) return `struct(a=${gen.Inner_getA(a.getAsStruct())})`;
      if (type === PtrKind.List) return `list(${a.getAsList().listLen()})`;
      return "skip";
    }
    case "-size": {
      const size = any().targetSize();
      return `words=${size.wordCount},caps=${size.capCount}`;
    }
    case "-u8":
      return `len=${any().getAsList(ElemSize.Byte).listLen()}`;
    case "-text":
      return `text(${any().getAsText()})`;
  }
  throw new Error(`unknown step ${step}`);
}

function run(kase: string, mode: string, step: string): string {
  const setup = setups.get(kase)!;
  const msg = Message.fromSegments(setup.segments, { depthLimit: setup.nesting });
  msg.capSlots = Array.from({ length: setup.capTable }, () => ({}));
  const recs: string[] = [];
  if (mode === "rec") msg.onRecoverable = (e) => recs.push(`REC\t${e.description} @ ${e.location}`);
  let out: string;
  try {
    out = `OK\t${stepValue(msg.root(), step)}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${(e as Error).message}`;
  }
  return [`${kase}\t${mode}\t${step}\t${out}`, ...recs].join("\t");
}

function check(cases: readonly string[], count: number, steps: (step: string) => boolean): void {
  const lines = expected.filter((line) => {
    const [kase, , step] = line.split("\t");
    return cases.includes(kase!) && steps(step!);
  });
  const got = lines.map((line) => {
    const [kase, mode, step] = line.split("\t");
    return run(kase!, mode!, step!);
  });
  expect(got).toEqual(lines);
  expect(got.length).toBe(count);
}

/** Copies are made by setters, which these readers do not change. */
const read = (step: string) => !step.endsWith("-copy");

describe("generated typed readers match C++ 1.6.1", () => {
  test("a List(Iface) element and the capability field of a struct list element check the word and the cap table", () => {
    check(["li-ptr", "li-ptr-nocaps", "li-comp", "lc"], 36, read);
  });

  test("an AnyPointer reader reads nothing until it is used", () => {
    check(["a-far-empty", "a-dfar-empty", "a-dpad-empty"], 18, read);
  });

  test("an AnyPointer reader opens a byte list as a list under the nesting limit and as Text past it", () => {
    check(["a-bytes-depth", "a-far-bytes-depth", "a-struct-depth", "a-cap-depth"], 16, read);
  });

  test("a List(AnyPointer) element is read when it is used, not when it is taken", () => {
    check(
      [
        "la-far-empty",
        "la-dfar-empty",
        "la-bytes-depth",
        "la-oob",
        "la-far-unknown",
        "la-void-trav",
        "la-depth",
        "la-ok",
        "la-comp",
      ],
      56,
      read,
    );
  });

  test("the getters that return a Ptr are unchanged", () => {
    expect(source).toContain("export function Holder_getA(ptr: Ptr): CapnpAnyPointer {");
    expect(source).toContain("export function CapHolder_getI(ptr: Ptr): Iface_Capability {");
  });
});
