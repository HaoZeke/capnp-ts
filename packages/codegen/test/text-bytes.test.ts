/**
 * Generated Text getters return the bytes Cap'n Proto C++ 1.6.1 holds.
 * The hex constants are what `asBytes()` gives on the C++ 1.6.1 code generated
 * from fixtures/text-bytes.capnp, and the canonical bytes of that builder.
 * fixtures/text-bytes.cgr.bin is `capnp compile -o- text-bytes.capnp`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import { CapnpError, canonicalizeFlat, Message, MessageBuilder } from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "text-bytes-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** `T.t` default `"\xff"`. */
const CPP_DEFAULT_T = "ff";
/** `T.l` default `["\xfe", "ok"]`. */
const CPP_DEFAULT_L0 = "fe";
const CPP_DEFAULT_L1 = "6f6b";
/** `T.ll` default `[["a"], ["\xfd"]]`, element [1][0]. */
const CPP_DEFAULT_LL1 = "fd";
/** `const c :Text = "a\xffb"`. */
const CPP_CONST_C = "61ff62";
/** `setU` with the 2 bytes ff fe, then canonical bytes of the message. */
const CPP_SET_U = "000000000000030000000000000000000000000000000000010000001a000000fffe000000000000";

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

async function loadGen(): Promise<Gen> {
  const ast = await walkCgr(
    new Uint8Array(readFileSync(join(here, "fixtures", "text-bytes.cgr.bin"))),
  );
  const file = ast.requestedFiles[0]!;
  const outFile = join(outDir, "text-bytes.ts");
  writeFileSync(outFile, emitModuleSource(ast, file.filename, file.id), "utf8");
  return (await import(outFile)) as Gen;
}

const gen = await loadGen();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function emptyRoot() {
  const builder = new MessageBuilder();
  builder.initRoot(gen.T_dataWordCount, gen.T_pointerCount);
  return Message.fromFlat(builder.toFlat()).root();
}

describe("Text bytes match C++ 1.6.1", () => {
  test("the bytes getter of a Text default keeps invalid UTF-8", () => {
    const root = emptyRoot();
    expect(hex(gen.T_getTBytes(root))).toBe(CPP_DEFAULT_T);
    expect(gen.T_getT(root)).toBe("\uFFFD");
  });

  test("List(Text) element bytes of a default keep invalid UTF-8", () => {
    const root = emptyRoot();
    expect(hex(gen.T_getLAtBytes(root, 0))).toBe(CPP_DEFAULT_L0);
    expect(hex(gen.T_getLAtBytes(root, 1))).toBe(CPP_DEFAULT_L1);
    expect(gen.T_getLAt(root, 0)).toBe("\uFFFD");
    expect(hex(gen.T_getLl(root).listGetP(1).listGetTextBytes(0))).toBe(CPP_DEFAULT_LL1);
  });

  test("a Text const has its bytes beside the decoded string", () => {
    expect(hex(gen.C_BYTES)).toBe(CPP_CONST_C);
    expect(gen.c).toBe("a\uFFFDb");
  });

  test("the Text setter stores bytes as given", () => {
    const builder = new MessageBuilder();
    const root = builder.initRoot(gen.T_dataWordCount, gen.T_pointerCount);
    gen.T_setU(root, Uint8Array.of(0xff, 0xfe));
    const reader = Message.fromFlat(builder.toFlat()).root();
    expect(hex(gen.T_getUBytes(reader))).toBe("fffe");
    expect(hex(canonicalizeFlat(builder.toFlat()))).toBe(CPP_SET_U);
  });

  test("ListBuilder.getTextBytes reads an element without decoding", () => {
    const builder = new MessageBuilder();
    const root = builder.initRoot(gen.T_dataWordCount, gen.T_pointerCount);
    const list = gen.T_getLBuilder(root);
    expect(hex(list.getTextBytes(0))).toBe(CPP_DEFAULT_L0);
  });

  test("getTextBytes rejects what getText rejects", () => {
    const builder = new MessageBuilder();
    builder.initRoot(0, 1).initStruct(0, 1, 0);
    const root = Message.fromFlat(builder.toFlat()).root();
    let textError: unknown;
    try {
      root.getText(0);
    } catch (e) {
      textError = e;
    }
    expect(textError).toBeInstanceOf(CapnpError);
    expect(() => root.getTextBytes(0)).toThrow((textError as Error).message);
  });
});
