/**
 * Generated hasX, disownX and adoptX of pointer fields that are not lists act
 * as the code Cap'n Proto C++ 1.6.1 generates for fixtures/pointer-ownership.capnp.
 * Each constant is what that C++ code printed for the same steps: a has flag,
 * the canonical bytes of the message, or the flat bytes when it holds a capability.
 * fixtures/pointer-ownership.cgr.bin is `capnp compile -o- pointer-ownership.capnp`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitModuleSource, walkCgr } from "../src/index.ts";
import {
  canonicalizeFlat,
  Message,
  MessageBuilder,
  type StructBuilder,
  wpMakeCap,
} from "../../runtime/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const scratch = join(repoRoot, ".tmp-codegen-tests");
mkdirSync(scratch, { recursive: true });
const outDir = mkdtempSync(join(scratch, "pointer-ownership-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const CPP_MOVE =
  "00000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000d0000001a0000000d000000120000000c000000010001001400000001000000686900000000000078790000000000000500000000000000010000002a00000066697665000000000600000000000000";
const CPP_DEFAULT =
  "000000000000060000000000000000000000000000000000000000000000000000000000000000000000000000000000fcffffff00000000";
const CPP_UNION_ADOPT =
  "00000000010008000200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000120000007879000000000000";
const CPP_CAP_FLAT =
  "000000000b00000000000000010009000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000300000000000000";

// biome-ignore lint/suspicious/noExplicitAny: generated module loaded at run time
type Gen = Record<string, any>;

async function loadGen(): Promise<Gen> {
  const ast = await walkCgr(
    new Uint8Array(readFileSync(join(here, "fixtures", "pointer-ownership.cgr.bin"))),
  );
  const file = ast.requestedFiles[0]!;
  const outFile = join(outDir, "pointer-ownership.ts");
  writeFileSync(outFile, emitModuleSource(ast, file.filename, file.id), "utf8");
  return (await import(outFile)) as Gen;
}

const gen = await loadGen();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function newHolder() {
  const builder = new MessageBuilder();
  const root: StructBuilder = builder.initRoot(gen.Holder_dataWordCount, gen.Holder_pointerCount);
  return { builder, root };
}

/** Store a capability pointer, as setting a client does in C++. */
function setCap(builder: MessageBuilder, sb: StructBuilder, ptrIndex: number): void {
  const slot = sb.slot(ptrIndex);
  builder.storeW(slot.seg, slot.word, wpMakeCap(builder.injectCap({})));
}

function flags(root: StructBuilder, names: string[]): string {
  return names.map((name) => (gen[`Holder_has${name}`](root) ? "1" : "0")).join("");
}

describe("generated pointer field ownership matches C++ 1.6.1", () => {
  test("hasX is false when unset, true when set, false after disownX", () => {
    const { builder, root } = newHolder();
    expect(flags(root, ["T", "D", "S", "A", "C"])).toBe("00000");
    gen.Holder_setT(root, "");
    gen.Holder_setD(root, new Uint8Array());
    gen.Holder_initS(root);
    root.initStruct(3, gen.Inner_dataWordCount, gen.Inner_pointerCount);
    setCap(builder, root, 4);
    expect(flags(root, ["T", "D", "S", "A", "C"])).toBe("11111");
    for (const name of ["T", "D", "S", "C"]) gen[`Holder_disown${name}`](root);
    expect(flags(root, ["T", "D", "S", "C"])).toBe("0000");
  });

  test("disownX and adoptX move Text, Data, struct and AnyPointer fields", () => {
    const { builder, root } = newHolder();
    gen.Holder_setT(root, "hi");
    gen.Holder_setD(root, new TextEncoder().encode("xy"));
    const s = gen.Holder_initS(root);
    gen.Inner_setN(s, 5);
    gen.Inner_setT(s, "five");
    gen.Inner_setN(root.initStruct(3, gen.Inner_dataWordCount, gen.Inner_pointerCount), 6);
    const child = gen.Holder_initChild(root);
    gen.Holder_adoptT(child, gen.Holder_disownT(root));
    gen.Holder_adoptD(child, gen.Holder_disownD(root));
    gen.Holder_adoptS(child, gen.Holder_disownS(root));
    gen.Holder_adoptA(child, gen.Holder_disownA(root));
    expect(hex(canonicalizeFlat(builder.toFlat()))).toBe(CPP_MOVE);
  });

  test("disownX of an unset field with a default gives a null orphan", () => {
    const { builder, root } = newHolder();
    const orphan = gen.Holder_disownSd(root);
    expect(gen.Holder_hasSd(root)).toBe(false);
    const reader = Message.fromFlat(builder.toFlat()).root();
    expect(gen.Inner_getN(gen.Holder_getSd(reader))).toBe(4);
    const child = gen.Holder_initChild(root);
    gen.Holder_adoptSd(child, orphan);
    expect(gen.Holder_hasSd(child)).toBe(false);
    expect(hex(canonicalizeFlat(builder.toFlat()))).toBe(CPP_DEFAULT);
  });

  test("hasX of a union arm checks the discriminant and adoptX selects the arm", () => {
    const { builder, root } = newHolder();
    gen.Holder_choice_setText(root, "abc");
    expect(gen.Holder_choice_hasText(root)).toBe(true);
    gen.Holder_choice_setNone(root);
    expect(gen.Holder_choice_hasText(root)).toBe(false);
    expect(gen.Holder_choice_hasBlob(root)).toBe(false);
    gen.Holder_setD(root, new TextEncoder().encode("xy"));
    gen.Holder_choice_adoptBlob(root, gen.Holder_disownD(root));
    expect(gen.Holder_choice_which(root)).toBe(gen.Holder_choice.blob);
    expect(gen.Holder_choice.blob).toBe(2);
    expect(hex(canonicalizeFlat(builder.toFlat()))).toBe(CPP_UNION_ADOPT);
  });

  test("disownX and adoptX move a capability pointer", () => {
    const { builder, root } = newHolder();
    setCap(builder, root, 4);
    gen.Holder_adoptCap2(root, gen.Holder_disownC(root));
    expect(gen.Holder_hasC(root)).toBe(false);
    expect(gen.Holder_hasCap2(root)).toBe(true);
    expect(hex(builder.toFlat())).toBe(CPP_CAP_FLAT);
  });
});
