/**
 * Generated list accessors build the bytes Cap'n Proto C++ 1.6.1 builds.
 * The hex constants are `capnp convert text:canonical fixtures/list-builders.capnp Root`
 * from the 1.6.1 tool, for the text literal written above each one.
 * fixtures/list-builders.cgr.bin is `capnp compile -o- list-builders.capnp`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import { canonicalizeFlat, Message, MessageBuilder } from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "list-builders-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/**
 * (voids = [void, void, void], bools = [true, false, true], i8s = [-1, 2],
 *  u16s = [65535, 1], i32s = [-7, 8], u64s = [18446744073709551615, 3],
 *  f32s = [1.5, -2], f64s = [0.25], colors = [blue, red], texts = ["ab", ""],
 *  blobs = ["\x01\x02", ""], nested = [[1, -2], [], [3]],
 *  inners = [(a = 7, b = "x"), (a = 9)], ints = [1], choice = (picked = [4, 5]))
 */
const CPP_ALL =
  "0000000001000f0001000000000000003900000018000000350000001900000035000000120000003500000013000000350000001400000035000000150000003900000014000000390000000d0000003900000013000000390000001600000045000000160000004d0000001e0000005d00000027000000710000000c00000071000000120000000500000000000000ff02000000000000ffff010000000000f9ffffff08000000ffffffffffffffff03000000000000000000c03f000000c0000000000000d03f0200000000000000050000001a000000050000000a0000006162000000000000000000000000000005000000120000000500000002000000010200000000000009000000130000000900000003000000050000000b0000000100feff00000000030000000000000008000000010001000700000000000000090000001200000009000000000000000000000000000000780000000000000001000000000000000405000000000000";
/** (i32s = [10, 0, 30], texts = ["x", "yz"], nested = [[], [7, 8]], blobs = ["\x00\x00\xff"]) */
const CPP_INIT =
  "0000000000000c0000000000000000000000000000000000000000000000000000000000000000001d0000001c000000000000000000000000000000000000000000000000000000000000000000000011000000160000001d0000000e00000021000000160000000a000000000000001e000000000000000500000012000000050000001a0000007800000000000000797a000000000000010000001a0000000000ff0000000000050000000300000001000000130000000700080000000000";
/** (ints = [9, 6]) */
const CPP_DEFAULT_COPY =
  "0000000000000e00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000140000000900000006000000";
/** () */
const CPP_EMPTY = "fcffffff00000000";
/** (blobs = ["hi"]) */
const CPP_BLOBS_HI =
  "0000000000000b000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000e00000001000000120000006869000000000000";

/** (inners = [(a = 1), (a = 2, b = "z")]) */
const CPP_INNERS =
  "0000000000000d000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000027000000080000000100010001000000000000000000000000000000020000000000000001000000120000007a00000000000000";

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

const ast = await walkCgr(
  new Uint8Array(readFileSync(join(here, "fixtures", "list-builders.cgr.bin"))),
);
const source = emitModuleSource(ast, ast.requestedFiles[0]!.filename, ast.requestedFiles[0]!.id);

async function loadGen(): Promise<Gen> {
  const outFile = join(outDir, "list-builders.ts");
  writeFileSync(outFile, source, "utf8");
  return (await import(outFile)) as Gen;
}

const gen = await loadGen();

function newRoot() {
  const builder = new MessageBuilder();
  const root = builder.initRoot(gen.Root_dataWordCount, gen.Root_pointerCount);
  return { builder, root };
}

function canonicalHex(builder: MessageBuilder): string {
  return Buffer.from(canonicalizeFlat(builder.toFlat())).toString("hex");
}

describe("generated list builders match C++ 1.6.1", () => {
  test("setX from arrays covers every list kind", () => {
    const { builder, root } = newRoot();
    gen.Root_setVoids(root, [undefined, undefined, undefined]);
    gen.Root_setBools(root, [true, false, true]);
    gen.Root_setI8s(root, [-1, 2]);
    gen.Root_setU16s(root, [65535, 1]);
    gen.Root_setI32s(root, [-7, 8]);
    gen.Root_setU64s(root, [18446744073709551615n, 3n]);
    gen.Root_setF32s(root, [1.5, -2]);
    gen.Root_setF64s(root, [0.25]);
    gen.Root_setColors(root, [gen.Color.blue, gen.Color.red]);
    gen.Root_setTexts(root, ["ab", ""]);
    gen.Root_setBlobs(root, [new Uint8Array([1, 2]), new Uint8Array()]);
    const nested = gen.Root_initNested(root, 3);
    nested.initList(0, 2).setI16(0, 1);
    nested.getList(0).setI16(1, -2);
    nested.initList(1, 0);
    nested.initList(2, 1).setI16(0, 3);
    gen.Root_initInners(root, 2);
    const inners = gen.Root_getInnersBuilder(root);
    gen.Inner_setA(inners.getStruct(0), 7);
    gen.Inner_setB(inners.getStruct(0), "x");
    gen.Inner_setA(inners.getStruct(1), 9);
    gen.Root_setInts(root, [1]);
    gen.Root_choice_setPicked(root, [4, 5]);
    expect(canonicalHex(builder)).toBe(CPP_ALL);
  });

  test("initX(n) returns a builder that writes in place", () => {
    const { builder, root } = newRoot();
    const ints = gen.Root_initI32s(root, 3);
    expect(ints.size()).toBe(3);
    ints.setI32(0, 10);
    ints.setI32(2, 30);
    const texts = gen.Root_initTexts(root, 2);
    texts.setText(0, "x");
    texts.setTextBytes(1, new TextEncoder().encode("yz"));
    const nested = gen.Root_initNested(root, 2);
    nested.initList(0, 0);
    const inner = nested.initList(1, 2);
    inner.setI16(0, 7);
    inner.setI16(1, 8);
    gen.Root_initBlobs(root, 1).initData(0, 3)[2] = 0xff;
    expect(canonicalHex(builder)).toBe(CPP_INIT);
  });

  test("getXBuilder copies the schema default before the first write", () => {
    const { builder, root } = newRoot();
    expect(gen.Root_hasInts(root)).toBe(false);
    const ints = gen.Root_getIntsBuilder(root);
    expect(ints.size()).toBe(2);
    expect(ints.getI32(1)).toBe(6);
    ints.setI32(0, 9);
    expect(gen.Root_hasInts(root)).toBe(true);
    expect(canonicalHex(builder)).toBe(CPP_DEFAULT_COPY);
  });

  test("getXBuilder on a null field without a default allocates nothing", () => {
    const { builder, root } = newRoot();
    expect(gen.Root_getI32sBuilder(root).size()).toBe(0);
    expect(gen.Root_hasI32s(root)).toBe(false);
    expect(canonicalHex(builder)).toBe(CPP_EMPTY);
  });

  test("hasX on a union arm is false when another arm is set", () => {
    const { root } = newRoot();
    gen.Root_choice_setPicked(root, [1]);
    expect(gen.Root_choice_hasPicked(root)).toBe(true);
    gen.Root_choice_setNone(root);
    expect(gen.Root_choice_hasPicked(root)).toBe(false);
  });

  test("disownX and adoptX move a list", () => {
    const { builder, root } = newRoot();
    gen.Root_setBlobs(root, [new TextEncoder().encode("hi")]);
    const orphan = gen.Root_disownBlobs(root);
    expect(gen.Root_hasBlobs(root)).toBe(false);
    gen.Root_adoptBlobs(root, orphan);
    expect(canonicalHex(builder)).toBe(CPP_BLOBS_HI);
  });

  test("getXBuilderAt returns the struct builder of an element, like C++ getX()[i]", () => {
    expect(source).toContain("export type Inner_Builder = StructBuilder;");
    expect(source).toContain(
      "export function Root_getInnersBuilderAt(ptr: StructBuilder, index: number): Inner_Builder {",
    );
    const { builder, root } = newRoot();
    gen.Root_initInners(root, 2);
    gen.Inner_setA(gen.Root_getInnersBuilderAt(root, 0), 1);
    const second = gen.Root_getInnersBuilderAt(root, 1);
    gen.Inner_setA(second, 2);
    gen.Inner_setB(second, "z");
    expect(() => gen.Root_getInnersBuilderAt(root, 2)).toThrow();
    expect(canonicalHex(builder)).toBe(CPP_INNERS);
  });

  test("setX still copies from a reader Ptr", () => {
    const src = newRoot();
    gen.Root_setBlobs(src.root, [new TextEncoder().encode("hi")]);
    const reader = Message.fromFlat(src.builder.toFlat()).root();
    const { builder, root } = newRoot();
    gen.Root_setBlobs(root, gen.Root_getBlobs(reader));
    expect(canonicalHex(builder)).toBe(CPP_BLOBS_HI);
  });
});
