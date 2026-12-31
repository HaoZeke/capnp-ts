/**
 * Added accessors whose names a schema already uses keep out of the way of
 * the older names. fixtures/name-collisions.capnp gives each added name to an
 * older accessor, a const or a nested node. fixtures/name-collisions.exports.txt
 * lists the exports of the module the earlier capnpc-ts generated for it,
 * which type-checked. fixtures/name-collisions-ptr.capnp nests a union struct
 * named Ptr. fixtures/name-collisions-lists.capnp gives the names of list
 * readers to a field and a const. Each fixtures/name-collisions-<name>-enum.capnp
 * and -union.capnp declares a top-level enum or union struct with the name of a
 * runtime type the generated module imports. fixtures/name-collisions-globals-enum.capnp
 * and -union.capnp declare top-level nodes, consts and a type parameter named
 * after each global the generated code refers to.
 * fixtures/name-collisions-runtime-enum.capnp and -union.capnp declare the
 * runtime names Ptr, StructBuilder, PtrKind and CapnpMessage, and a type
 * parameter named Ptr. fixtures/name-collisions-helpers-enum.capnp and
 * -union.capnp declare top-level nodes and type parameters named after the
 * types a module declares for AnyPointer and brand parameters, such as
 * CapnpAnyPointer. fixtures/name-collisions-reserved.capnp names consts with
 * words a module cannot declare. Each `.cgr.bin` is
 * `capnp compile -o- <schema>`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import { Message, MessageBuilder, type StructBuilder } from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "name-collisions-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

async function emit(stem: string): Promise<{ src: string; file: string }> {
  const ast = await walkCgr(new Uint8Array(readFileSync(join(here, "fixtures", `${stem}.cgr.bin`))));
  const rf = ast.requestedFiles[0]!;
  const src = emitModuleSource(ast, rf.filename, rf.id);
  const file = join(outDir, `${stem}.ts`);
  writeFileSync(file, src, "utf8");
  return { src, file };
}

const main = await emit("name-collisions");
const ptrCase = await emit("name-collisions-ptr");
const listCase = await emit("name-collisions-lists");
const importStems = ["elemsize", "listbuilder", "orphan"].flatMap((name) =>
  ["enum", "union"].map((kind) => `name-collisions-${name}-${kind}`),
);
const importCases = await Promise.all(importStems.map((stem) => emit(stem)));
const globalStems = ["enum", "union"].map((kind) => `name-collisions-globals-${kind}`);
const globalCases = await Promise.all(globalStems.map((stem) => emit(stem)));
const runtimeStems = ["enum", "union"].map((kind) => `name-collisions-runtime-${kind}`);
const runtimeCases = await Promise.all(runtimeStems.map((stem) => emit(stem)));
const helperStems = ["enum", "union"].map((kind) => `name-collisions-helpers-${kind}`);
const helperCases = await Promise.all(helperStems.map((stem) => emit(stem)));
const reservedCase = await emit("name-collisions-reserved");
const gen = (await import(main.file)) as Gen;
const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s);

function exportsOf(src: string): string[] {
  const out = new Set<string>();
  for (const m of src.matchAll(/^export (const|function|type|class) ([A-Za-z0-9_$]+)/gm)) {
    out.add(`${m[1]} ${m[2]}`);
  }
  return [...out].sort();
}

function newRoot() {
  const builder = new MessageBuilder();
  const root: StructBuilder = builder.initRoot(gen.Root_dataWordCount, gen.Root_pointerCount);
  return { builder, root };
}

describe("added accessor names", () => {
  test("every earlier export keeps its name and kind", () => {
    const earlier = readFileSync(join(here, "fixtures", "name-collisions.exports.txt"), "utf8")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(earlier.length).toBe(125);
    const now = new Set(exportsOf(main.src));
    expect(earlier.filter((e) => !now.has(e))).toEqual([]);
  });

  test("a taken name gets '_' appended", () => {
    const added = exportsOf(main.src).filter((e) => e.endsWith("_"));
    expect(added).toEqual([
      "const GREETING_BYTES_",
      "function Root_adoptLabel_",
      "function Root_disownLabel_",
      "function Root_getItemsBuilderAt_",
      "function Root_getItemsBuilder_",
      "function Root_getLabelBytes_",
      "function Root_getNumsBuilder_",
      "function Root_getPartsBuilderAt_",
      "function Root_getPartsBuilder_",
      "function Root_getTagsAtBytes_",
      "function Root_hasLabel_",
      "function Root_initNums_",
      "type Box_Builder_",
      "type Root_Builder_",
    ]);
    expect(main.src).toContain("const ROOT_LABEL_DEFAULT_BYTES_ = ");
    expect(main.src).toContain("const ROOT_TITLE_DEFAULT_BYTES_ = ");
    expect(main.src).toContain(
      "export function Root_getBoxesBuilderAt(ptr: StructBuilder, index: number): Box_Builder_<Item_Ptr> {",
    );
  });

  test("earlier fields, consts and nested nodes read as before", () => {
    expect(gen.Root_initNums).toBe(7);
    expect(gen.Root_hasLabel).toBe(true);
    expect(gen.Root_disownLabel).toBe("d");
    expect(gen.Root_adoptLabel).toBe("a");
    expect(gen.Root_getNumsBuilder).toBe(3);
    expect(gen.Root_itemsShape).toBe("s");
    expect(gen.Root_titleDefault).toBe("u");
    expect(gen.ROOT_TITLE_DEFAULT_BYTES).toEqual(bytes("u"));
    expect(gen.Root_labelDefault.listLen()).toBe(2);
    expect(gen.greeting).toBe("hi");
    expect(gen.GREETING_BYTES).toEqual({ one: 0 });
    expect(gen.Root_Builder).toEqual({ a: 0, b: 1 });

    const { builder, root } = newRoot();
    gen.Root_setItemsBuilder(root, 42);
    gen.Root_setItemsBuilderAt(root, "at");
    gen.Root_setLabelBytes(root, new Uint8Array([1, 2]));
    gen.Root_setTagsAtBytes(root, true);
    gen.Root_setInitFoo(root, "i");
    gen.Root_setHasFoo(root, true);
    gen.Root_setFooBytes(root, 9);
    const parts = gen.Root_initPartsBuilder(root, 2);
    expect(parts).toBeDefined();
    gen.Item_setN(gen.Root_getPartsBuilderBuilderAt(root, 1), 11);

    const r = Message.fromFlat(builder.toFlat()).root();
    expect(gen.Root_getItemsBuilder(r)).toBe(42);
    expect(gen.Root_getItemsBuilderAt(r)).toBe("at");
    expect(gen.Root_getLabelBytes(r)).toEqual(new Uint8Array([1, 2]));
    expect(gen.Root_getTagsAtBytes(r)).toBe(true);
    expect(gen.Root_getInitFoo(r)).toBe("i");
    expect(gen.Root_getHasFoo(r)).toBe(true);
    expect(gen.Root_getFooBytes(r)).toBe(9);
    expect(gen.Root_getPartsBuilder(r).listLen()).toBe(2);
    expect(gen.Root_getPartsBuilderLen(r)).toBe(2);
    expect(gen.Item_getN(gen.Root_getPartsBuilderAt(r, 1))).toBe(11);
  });

  test("renamed added accessors act on their own field", () => {
    expect(gen.GREETING_BYTES_).toEqual(bytes("hi"));
    const { builder, root } = newRoot();
    expect(gen.Root_hasLabel_(root)).toBe(false);
    gen.Root_initItems(root, 2);
    gen.Item_setN(gen.Root_getItemsBuilderAt_(root, 1), 5);
    expect(gen.Root_getItemsBuilder_(root).length).toBe(2);
    gen.Root_setTags(root, ["ab"]);
    gen.Root_initNums_(root, 3).setU32(2, 8);
    gen.Root_getNumsBuilder_(root).setU32(0, 6);
    gen.Root_initParts(root, 1);
    gen.Item_setN(gen.Root_getPartsBuilderAt_(root, 0), 3);
    expect(gen.Root_getPartsBuilder_(root).length).toBe(1);
    gen.Root_initBoxes(root, 1);
    expect(gen.Root_getBoxesBuilderAt(root, 0)).toBeDefined();

    const r = Message.fromFlat(builder.toFlat()).root();
    expect(gen.Root_hasLabel_(r)).toBe(false);
    expect(gen.Root_getLabelBytes_(r)).toEqual(bytes("dflt"));
    expect(gen.Root_getTitleBytes(r)).toEqual(bytes("t"));
    expect(gen.Item_getN(gen.Root_getItemsAt(r, 1))).toBe(5);
    expect(gen.Root_getTagsAtBytes_(r, 0)).toEqual(bytes("ab"));
    expect(gen.Root_getNums(r).listLen()).toBe(3);
    expect(gen.Item_getN(gen.Root_getPartsAt(r, 0))).toBe(3);

    gen.Root_setTitle(root, "move");
    gen.Root_adoptLabel_(root, gen.Root_disownTitle(root));
    expect(gen.Root_hasLabel_(root)).toBe(true);
    expect(gen.Root_hasTitle(root)).toBe(false);
    expect(gen.Root_getLabel(Message.fromFlat(builder.toFlat()).root())).toBe("move");
  });

  test("a nested union struct named Ptr leaves Outer_Ptr to it", () => {
    expect(ptrCase.src).toContain("export type Outer_Ptr_ = Ptr;");
    expect(ptrCase.src).toContain("export type Outer_Ptr = (typeof Outer_Ptr)[keyof typeof Outer_Ptr];");
    expect(ptrCase.src).toContain("export function User_getOuter(ptr: Ptr): Outer_Ptr_ {");
    expect(ptrCase.src).toContain("export type Outer_Builder = StructBuilder;");
  });

  test("list readers take '_' when a field or const has their name", async () => {
    const lists = (await import(listCase.file)) as Gen;
    expect(exportsOf(listCase.src).filter((e) => e.endsWith("_"))).toEqual([
      "function Root_getBlobsLen_",
      "function Root_getXsAt_",
      "function Root_getXsLen_",
    ]);
    expect(lists.Root_getBlobsLen).toBe(4);
    const builder = new MessageBuilder();
    const root = builder.initRoot(lists.Root_dataWordCount, lists.Root_pointerCount);
    lists.Root_setXsLen(root, 200);
    lists.Root_setXsAt(root, "at");
    lists.Root_initXs(root, 2).setU32(1, 0xffffffff);
    lists.Root_setBlobs(root, [new Uint8Array([7])]);
    const r = Message.fromFlat(builder.toFlat()).root();
    expect(lists.Root_getXsLen(r)).toBe(200);
    expect(lists.Root_getXsAt(r)).toBe("at");
    expect(lists.Root_getXsLen_(r)).toBe(2);
    expect(lists.Root_getXsAt_(r, 1)).toBe(4294967295);
    expect(lists.Root_getBlobsLen_(r)).toBe(1);
    expect(lists.Root_getBlobsAt(r, 0)).toEqual(new Uint8Array([7]));
  });

  test("runtime types are imported under names a schema cannot declare", () => {
    for (const { src } of importCases) {
      for (const m of src.matchAll(/^import (?:type )?\{([^}]*)\} from "@haozeke\/capnp";$/gm)) {
        for (const spec of m[1]!.split(",").map((x) => x.trim())) {
          if (["Ptr", "StructBuilder", "Message as CapnpMessage", "PtrKind"].includes(spec)) continue;
          expect(spec).toMatch(/^\w+ as __capnp_\w+$/);
        }
      }
    }
    expect(importCases[0]!.src).toContain("export const ElemSize = {");
    expect(importCases[4]!.src).toContain("export function Holder_disownT(ptr: StructBuilder): __capnp_Orphan {");
  });

  test("a schema name does not hide a global the module refers to", async () => {
    for (const [i, { src, file }] of globalCases.entries()) {
      const g = (await import(file)) as Gen;
      for (const name of ["Array", "BigInt", "Error", "Infinity", "NaN", "Object", "Uint8Array"]) {
        expect(g[name]).toEqual(i === 0 ? { a: 0 } : { a: 0, b: 1 });
      }
      expect(g.undefined).toBe(7);
      expect(g.bytes).toEqual(new Uint8Array([1, 2]));
      expect(g.BYTES_APPLIED_ANNOTATIONS[0].value).toEqual(new Uint8Array([3]));
      expect(g.GREETING_BYTES).toEqual(bytes("hi"));
      expect(g.notANumber).toBeNaN();
      expect(g.positive).toBe(Infinity);
      expect(g.negative).toBe(-Infinity);
      expect(g.nothing).toBeUndefined();

      const builder = new MessageBuilder();
      const root: StructBuilder = builder.initRoot(g.Holder_dataWordCount, g.Holder_pointerCount);
      g.Holder_setNums(root, [1, 2]);
      g.Holder_setBigs(root, [-1n, -9223372036854775808n]);
      g.Holder_setLabel(root, new Uint8Array([0xff]));
      g.Holder_setBlobs(root, [new Uint8Array([9])]);
      g.Holder_setVoids(root, [undefined, undefined]);
      const boxMessage = new MessageBuilder();
      g.Box_setBlob(boxMessage.initRoot(g.Box_dataWordCount, g.Box_pointerCount), new Uint8Array([4]));
      const box = Message.fromFlat(boxMessage.toFlat()).root();
      const r = Message.fromFlat(builder.toFlat()).root();
      expect(g.Holder_getNumsAt(r, 1)).toBe(2);
      expect(g.Holder_getBig(r)).toBe(-5n);
      expect(g.Holder_getBigsAt(r, 1)).toBe(-9223372036854775808n);
      expect(g.Holder_getLabelBytes(r)).toEqual(new Uint8Array([0xff]));
      expect(g.Holder_getBlob(r)).toEqual(new Uint8Array([10, 11]));
      expect(g.Holder_getBlobsAt(r, 0)).toEqual(new Uint8Array([9]));
      expect(g.Holder_getVoidsAt(r, 1)).toBeUndefined();
      expect(g.Holder_getRatio(r)).toBeNaN();
      expect(g.Holder_getFloor(r)).toBe(-Infinity);
      expect(g.Box_getBlob(box)).toEqual(new Uint8Array([4]));

      const server = new (class extends g.SubServer {
        call() {}
        more() {}
      })();
      expect(() => server.dispatch(g.SUB_INTERFACE_ID, 9, r, root)).toThrow("Method not implemented.");
      expect(() => server.dispatch(1n, 0, r, root)).toThrow("Requested interface not implemented.");
      expect(src).not.toContain("\u0001");
    }
    expect(globalCases[0]!.src).toContain("const __capnp_Array = globalThis.Array;\n");
    expect(globalCases[0]!.src).toContain("type __capnp_Uint8Array = globalThis.Uint8Array;\n");
    expect(globalCases[1]!.src).toContain(
      'const __capnp_Array: globalThis.ArrayConstructor = (0, eval)("this").Array;\n',
    );
    for (const { src } of [main, ptrCase, listCase, ...importCases]) {
      expect(src).not.toContain("globalThis");
      expect(src).not.toContain("\u0001");
    }
  });

  test("runtime names a schema declares are imported under an alias", async () => {
    for (const [i, { src, file }] of runtimeCases.entries()) {
      expect(src).toContain(
        "import type { Orphan as __capnp_Orphan, Ptr as __capnp_Ptr, StructBuilder as __capnp_StructBuilder } from",
      );
      expect(src).toContain("Message as __capnp_Message }");
      const g = (await import(file)) as Gen;
      for (const name of ["Ptr", "StructBuilder", "PtrKind", "CapnpMessage"]) {
        expect(g[name]).toEqual(i === 0 ? { a: 0 } : { a: 0, b: 1 });
      }
      expect(g.Inner_getX(g.boxed)).toBe(9);
      const builder = new MessageBuilder();
      const root: StructBuilder = builder.initRoot(g.Holder_dataWordCount, g.Holder_pointerCount);
      g.Holder_setLabel(root, "set");
      const r = Message.fromFlat(builder.toFlat()).root();
      expect(g.Inner_getX(g.Holder_getInner(r))).toBe(3);
      expect(g.Holder_getNumsAt(r, 1)).toBe(2);
      expect(g.Holder_getLabel(r)).toBe("set");
      expect(src).not.toContain("\u0001");
    }
    for (const { src } of [main, ptrCase, listCase, ...importCases, ...globalCases]) {
      expect(src).not.toContain("__capnp_Ptr");
      expect(src).not.toContain("__capnp_StructBuilder");
      expect(src).not.toContain("__capnp_Message");
    }
  });

  test("helper types a schema declares are declared under an alias", async () => {
    const [enums, unions] = helperCases as [{ src: string; file: string }, { src: string; file: string }];
    const helpers = [
      "CapnpAnyPointer",
      "CapnpAnyStruct",
      "CapnpAnyList",
      "CapnpCapability",
      "CapnpBranded",
      "CapnpText",
      "CapnpData",
      "CapnpList",
    ];
    const g = (await import(enums.file)) as Gen;
    for (const name of helpers) {
      expect(g[name]).toEqual({ a: 0 });
      expect(enums.src).toMatch(new RegExp(`^export type __capnp_${name}\\b`, "m"));
    }
    expect(enums.src).toContain("export function Box_getA<T extends __capnp_CapnpAnyPointer = __capnp_CapnpAnyPointer>(");
    const u = (await import(unions.file)) as Gen;
    for (const name of ["CapnpAnyPointer", "CapnpText", "CapnpList"]) expect(u[name]).toEqual({ a: 0, b: 1 });
    // A type parameter hides the helper as well; the others keep their names.
    expect(unions.src).toContain("export type __capnp_CapnpBranded<T> =");
    expect(unions.src).toContain("export type CapnpData = Ptr;");
    expect(unions.src).toContain(
      "export type Box_Ptr<CapnpAnyPointer extends __capnp_CapnpAnyPointer = __capnp_CapnpAnyPointer, CapnpBranded extends __capnp_CapnpAnyPointer = __capnp_CapnpAnyPointer> = Ptr & __capnp_CapnpBranded<[CapnpAnyPointer, CapnpBranded]>;",
    );
    const builder = new MessageBuilder();
    builder.initRoot(g.Holder_dataWordCount, g.Holder_pointerCount);
    const r = Message.fromFlat(builder.toFlat()).root();
    expect(g.Box_getT(g.Holder_getB(r))).toBe("");
    expect(u.Holder_getAnyReader(r).isNull()).toBe(true);
    for (const { src } of [enums, unions]) expect(src).not.toContain("\u0001");
    for (const { src } of [main, ptrCase, listCase, ...importCases, ...globalCases, ...runtimeCases]) {
      expect(src).not.toContain("__capnp_Capnp");
    }
  });

  test("a const named with a reserved word is exported with '_' appended", async () => {
    const g = (await import(reservedCase.file)) as Gen;
    expect(g.new_).toBe("fresh");
    expect(g.NEW_BYTES).toEqual(bytes("fresh"));
    expect(g.NEW_APPLIED_ANNOTATIONS[0].value).toBe(1);
    expect(g.default_).toEqual(new Uint8Array([1, 2]));
    expect(g.Inner_getX(g.with_)).toBe(5);
    expect(g.void_).toBeUndefined();
    const words = [...reservedCase.src.matchAll(/^const (\w+) :UInt32 = (\d+);$/gm)];
    const schema = readFileSync(join(here, "fixtures", "name-collisions-reserved.capnp"), "utf8");
    const declared = [...schema.matchAll(/^const (\w+) :UInt32 = (\d+);$/gm)];
    expect(words.length).toBe(0);
    expect(declared.length).toBe(44);
    for (const [, word, value] of declared) expect(g[`${word}_`]).toBe(Number(value));
  });

  test("every module type-checks under strict tsc", () => {
    writeFileSync(
      join(outDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          paths: { "@haozeke/capnp": [join(repoRoot, "packages", "runtime", "src", "index.ts")] },
        },
        files: [
          "name-collisions.ts",
          "name-collisions-ptr.ts",
          "name-collisions-lists.ts",
          ...importStems.map((stem) => `${stem}.ts`),
          ...globalStems.map((stem) => `${stem}.ts`),
          ...runtimeStems.map((stem) => `${stem}.ts`),
          ...helperStems.map((stem) => `${stem}.ts`),
          "name-collisions-reserved.ts",
        ],
      }),
    );
    const checked = spawnSync(
      "bunx",
      ["tsc", "-p", join(outDir, "tsconfig.json"), "--pretty", "false"],
      { encoding: "utf8" },
    );
    expect(`${checked.stdout ?? ""}\n${checked.stderr ?? ""}`).not.toContain("error TS");
    expect(checked.status).toBe(0);
  }, 60_000);
});
