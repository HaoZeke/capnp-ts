/**
 * Scalar fields at the offsets the schema compiler chose, with and without
 * defaults, in a union and in a group.
 *
 * golden/scalar-layout-161.txt holds `text|flat bytes in hex|capnp decode`
 * for each value, with newlines of the decode output written as `\n`.
 * golden/scalar-layout.cgr.bin is the CodeGeneratorRequest. Both come from
 * Cap'n Proto C++ 1.6.1:
 *
 *   capnp compile -o- scalar-layout.capnp > golden/scalar-layout.cgr.bin
 *   echo "<text>" | capnp encode scalar-layout.capnp Scalars
 *   capnp decode scalar-layout.capnp Scalars
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitModuleSource } from "../../codegen/src/emit.ts";
import { walkCgr } from "../../codegen/src/cgr-walk.ts";
import {
  Message,
  MessageBuilder,
  type Ptr,
  SchemaLoader,
  type StructBuilder,
  decodeText,
  f32ToBits,
  prettyPrint,
  readDynamicRoot,
  serializeToFlat,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const cgr = new Uint8Array(readFileSync(join(golden, "scalar-layout.cgr.bin")));
const loader = SchemaLoader.fromCgr(cgr);
const schema = loader.resolveStruct("Scalars");

const cases = readFileSync(join(golden, "scalar-layout-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const [text, hex, decoded] = line.split("|") as [string, string, string];
    return { text, bytes: Uint8Array.from(Buffer.from(hex, "hex")), decoded: decoded.replaceAll("\\n", "\n") };
  });

const PLAIN = [
  "B", "I8", "I16", "I32", "I64", "U8", "U16", "U32", "U64", "F32", "F64", "E",
  "Bd", "I8d", "I16d", "I32d", "I64d", "U8d", "U16d", "U32d", "U64d", "F32d", "F64d", "Ed", "B2",
] as const;

type Get = (p: Ptr) => number | bigint | boolean;
type Set = (b: StructBuilder, v: never) => void;
type Generated = Record<string, unknown> & {
  Scalars_u_which(p: Ptr): number;
  Scalars_initU(b: StructBuilder): StructBuilder;
  Scalars_initG(b: StructBuilder): StructBuilder;
};

let gen: Generated;
let outDir = "";

beforeAll(async () => {
  const ast = await walkCgr(cgr);
  const file = ast.requestedFiles[0];
  const source = emitModuleSource(ast, file?.filename ?? "scalar-layout.capnp", file?.id).replaceAll(
    'from "@haozeke/capnp"',
    'from "../../src/index.ts"',
  );
  outDir = mkdtempSync(join(import.meta.dir, ".tmp-scalar-layout-"));
  const outFile = join(outDir, "scalars.ts");
  writeFileSync(outFile, source);
  gen = (await import(outFile)) as Generated;
});

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const getter = (name: string): Get => gen[`Scalars_get${name}`] as Get;
const setter = (name: string): Set => gen[`Scalars_set${name}`] as Set;

/** Copies every field with the generated getters and setters into a new message. */
function copyGenerated(src: Ptr): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(schema.dataWordCount, schema.pointerCount);
  for (const name of PLAIN) setter(name)(root, getter(name)(src) as never);
  const u = gen.Scalars_initU(root);
  if (gen.Scalars_u_which(src) === 0) {
    (gen.Scalars_u_setUa as Set)(u, (gen.Scalars_u_getUa as Get)(src) as never);
  } else {
    (gen.Scalars_u_setUb as Set)(u, (gen.Scalars_u_getUb as Get)(src) as never);
  }
  const g = gen.Scalars_initG(root);
  (gen.Scalars_g_setGx as Set)(g, (gen.Scalars_g_getGx as Get)(src) as never);
  (gen.Scalars_g_setGy as Set)(g, (gen.Scalars_g_getGy as Get)(src) as never);
  return b.toFlat();
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("scalar fields match Cap'n Proto C++ 1.6.1", () => {
  test("the golden has three values", () => {
    expect(cases.length).toBe(3);
  });

  for (const [i, c] of cases.entries()) {
    test(`value ${i}: the dynamic API prints what capnp decode prints`, () => {
      expect(prettyPrint(readDynamicRoot(Message.fromFlat(c.bytes), schema))).toBe(c.decoded);
    });

    test(`value ${i}: the text parser writes the bytes capnp encode writes`, () => {
      expect(hex(serializeToFlat(decodeText(c.text, schema)))).toBe(hex(c.bytes));
    });

    test(`value ${i}: generated getters read what the dynamic API reads`, () => {
      const root = Message.fromFlat(c.bytes).root();
      const dyn = readDynamicRoot(Message.fromFlat(c.bytes), schema);
      for (const name of PLAIN) {
        const field = name[0]!.toLowerCase() + name.slice(1);
        const t = schema.getFieldByName(field).getType();
        const v = dyn.get(field);
        const want = t.isEnum()
          ? v.asEnum().raw
          : t.isBool()
            ? v.asBool()
            : t.isFloat32() || t.isFloat64()
              ? v.asNumber()
              : v.asBigInt();
        const got = getter(name)(root);
        if (typeof want === "number" && Number.isNaN(want)) expect([name, Number.isNaN(got as number)]).toEqual([name, true]);
        else expect([name, got]).toEqual([name, typeof want === "bigint" && typeof got === "number" ? Number(want) : want]);
      }
    });

    test(`value ${i}: generated setters write the bytes capnp encode writes`, () => {
      expect(hex(copyGenerated(Message.fromFlat(c.bytes).root()))).toBe(hex(c.bytes));
    });
  }

  test("Float32 -0 and the NaN in a defaulted field keep the bits C++ wrote", () => {
    const root = Message.fromFlat(cases[1]!.bytes).root();
    expect(Object.is(getter("F32")(root), -0)).toBe(true);
    expect(f32ToBits(getter("F32d")(root) as number)).toBe(0x7fc00000);
  });
});
