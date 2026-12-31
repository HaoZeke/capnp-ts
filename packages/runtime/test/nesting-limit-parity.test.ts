/**
 * Nesting limits match Cap'n Proto C++ 1.4.0. A level is spent only when a
 * struct or list is entered, and only after a default is substituted. Text
 * and Data do not spend a level. A composite element's pointer or primitive
 * is not an extra struct entry.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitModuleSource } from "../../codegen/src/emit.ts";
import { walkCgr } from "../../codegen/src/cgr-walk.ts";
import {
  CapnpError,
  DynamicListReader,
  DynamicStructReader,
  ElemSize,
  Message,
  MessageBuilder,
  Ptr,
  PtrKind,
  SchemaLoader,
  StructBuilder,
  deepCopyPtr,
  type ListSchema,
  type StructSchema,
} from "../src/index.ts";

const SCHEMA = `@0xae42ea5f0e2c22e2;
struct Inner {
  t @0 :Text = "hi";
  n @1 :Int32 = 7;
  child @2 :Inner;
}
struct Holder {
  t @0 :Text;
  d @1 :Data;
  inner @2 :Inner = (t = "def", n = 3, child = (t = "nest"));
  texts @3 :List(Text) = ["a", "b"];
  any @4 :AnyPointer;
  lol @5 :List(List(Text));
  compTexts @6 :List(Text);
  nums @7 :List(Int32);
}
struct NodeD {
  name @0 :Text;
  next @1 :NodeD = (name = "a", next = (name = "b"));
}
struct MidD {
  node @0 :NodeD;
  tail @1 :Text = "t";
}
struct WrapD {
  mid @0 :MidD = (tail = "t");
}
struct NodeBare {
  name @0 :Text;
  next @1 :NodeBare = (name = "from-schema");
}
struct WrapBare {
  node @0 :NodeBare;
}
struct Fresh {
  n @0 :Int32 = 1;
  inner @1 :Inner = (t = "def", child = (t = "nest"));
}
`;

interface Generated {
  Holder_getT(ptr: Ptr): string;
  Holder_getD(ptr: Ptr): Uint8Array;
  Holder_getInner(ptr: Ptr): Ptr;
  Holder_getTexts(ptr: Ptr): Ptr;
  Holder_getTextsLen(ptr: Ptr): number;
  Holder_getTextsAt(ptr: Ptr, index: number): string;
  Holder_getAny(ptr: Ptr): Ptr;
  Holder_getLol(ptr: Ptr): Ptr;
  Holder_getLolAt(ptr: Ptr, index: number): Ptr;
  Holder_getCompTexts(ptr: Ptr): Ptr;
  Holder_getCompTextsAt(ptr: Ptr, index: number): string;
  Holder_getNums(ptr: Ptr): Ptr;
  Inner_getT(ptr: Ptr): string;
  Inner_getN(ptr: Ptr): number;
  Inner_getChild(ptr: Ptr): Ptr;
  WrapD_getMid(ptr: Ptr): Ptr;
  MidD_getTail(ptr: Ptr): string;
  MidD_getNode(ptr: Ptr): Ptr;
  NodeD_getName(ptr: Ptr): string;
  NodeD_getNext(ptr: Ptr): Ptr;
  WrapBare_getNode(ptr: Ptr): Ptr;
  NodeBare_getName(ptr: Ptr): string;
  NodeBare_getNext(ptr: Ptr): Ptr;
  Fresh_getN(ptr: Ptr): number;
  Fresh_getInner(ptr: Ptr): Ptr;
}

function holderBytes(text: string | null, data: Uint8Array | null): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 4);
  if (text !== null) root.setText(0, text);
  if (data !== null) root.setData(1, data);
  return b.toFlat();
}

function emptyStruct(pwords: number): Uint8Array {
  const b = new MessageBuilder();
  b.initRoot(0, pwords);
  return b.toFlat();
}

/** Inline-composite lists under a Holder, plus a pointer-list text and an any-pointer. */
function filledHolder(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 8);
  const texts = root.initPointerList(3, 1);
  new StructBuilder(b, texts.seg, texts.word, 0, 1).setText(0, "p0");
  root.setText(4, "z");
  const lol = root.initCompositeList(5, 1, 0, 1);
  lol.initCompositeList(0, 1, 0, 1).setText(0, "b");
  root.initCompositeList(6, 1, 0, 1).setText(0, "c0");
  root.initCompositeList(7, 1, 1, 0).setU32(0, 42);
  return b.toFlat();
}

/** A composite list promoted to the root, the shape C++ reads at nestingLimit 1. */
function liftList(fill: (root: StructBuilder) => void): Uint8Array {
  const b = new MessageBuilder();
  fill(b.initRoot(0, 1));
  const src = Message.fromFlat(b.toFlat()).root("struct").getP(0);
  const out = new MessageBuilder();
  deepCopyPtr(src, out, out.rootSlot(), 0);
  return out.toFlat();
}

function open(bytes: Uint8Array, depthLimit: number): Ptr {
  return Message.fromFlat(bytes, { traversalWords: 10000, depthLimit }).root("struct");
}

function openList(bytes: Uint8Array, depthLimit: number): Ptr {
  return Message.fromFlat(bytes, { traversalWords: 10000, depthLimit }).root("list");
}

function expectDepth(fn: () => void): void {
  try {
    fn();
    expect.unreachable("expected DEPTH");
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    expect((e as CapnpError).code).toBe("DEPTH");
  }
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

describe("C++ 1.4.0 nesting limit", () => {
  let holder: StructSchema;
  let wrapD: StructSchema;
  let wrapBare: StructSchema;
  let fresh: StructSchema;
  let compTexts: ListSchema;
  let lolList: ListSchema;
  let gen: Generated;
  let outDir = "";
  const live = holderBytes("hi", new Uint8Array([0x61, 0x62]));
  const blank = holderBytes(null, null);
  const filled = filledHolder();
  const rootTexts = liftList((root) => root.initCompositeList(0, 1, 0, 1).setText(0, "hi"));
  const rootLol = liftList((root) => {
    root.initCompositeList(0, 1, 0, 1).initCompositeList(0, 1, 0, 1).setText(0, "hi");
  });
  const aged = (() => {
    const b = new MessageBuilder();
    b.initRoot(1, 0);
    return b.toFlat();
  })();

  beforeAll(async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "nest-schema-"));
    const schemaPath = join(srcDir, "repro.capnp");
    writeFileSync(schemaPath, SCHEMA);
    const compiled = spawnSync("capnp", ["compile", "-o-", schemaPath], {
      maxBuffer: 8 << 20,
    });
    if (compiled.status !== 0) {
      throw new Error(compiled.stderr.toString() || "capnp compile failed");
    }
    const cgr = new Uint8Array(compiled.stdout);
    const loader = SchemaLoader.fromCgr(cgr);
    holder = loader.resolveStruct("Holder");
    wrapD = loader.resolveStruct("WrapD");
    wrapBare = loader.resolveStruct("WrapBare");
    fresh = loader.resolveStruct("Fresh");
    compTexts = holder.getFieldByName("compTexts").getType().asList();
    lolList = holder.getFieldByName("lol").getType().asList();
    const ast = await walkCgr(cgr);
    const file = ast.requestedFiles[0];
    const source = emitModuleSource(ast, file?.filename ?? schemaPath, file?.id).replaceAll(
      'from "@haozeke/capnp"',
      'from "../../src/index.ts"',
    );
    outDir = mkdtempSync(join(import.meta.dir, ".tmp-nesting-"));
    const outFile = join(outDir, "repro.ts");
    writeFileSync(outFile, source);
    gen = (await import(outFile)) as Generated;
  });

  afterAll(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
  });

  function checkStatic(bytes: Uint8Array, text: string, dataHex: string): void {
    for (const limit of [1, 2, 3, 4, 5] as const) {
      const root = open(bytes, limit);
      expect(gen.Holder_getT(root)).toBe(text);
      expect(hex(gen.Holder_getD(root))).toBe(dataHex);
      if (limit === 1) {
        expectDepth(() => gen.Holder_getInner(root));
        expectDepth(() => gen.Holder_getTexts(root));
        continue;
      }
      const inner = gen.Holder_getInner(root);
      expect(gen.Inner_getT(inner)).toBe("def");
      expect(gen.Inner_getN(inner)).toBe(3);
      if (limit === 2) {
        expectDepth(() => gen.Inner_getChild(inner));
      } else {
        expect(gen.Inner_getT(gen.Inner_getChild(inner))).toBe("nest");
      }
      expect(gen.Holder_getTextsLen(root)).toBe(2);
      expect(gen.Holder_getTextsAt(root, 0)).toBe("a");
      expect(gen.Holder_getTextsAt(root, 1)).toBe("b");
    }
  }

  function checkDynamic(bytes: Uint8Array, text: string, dataHex: string): void {
    for (const limit of [1, 2, 3, 4, 5] as const) {
      const root = new DynamicStructReader(holder, open(bytes, limit));
      expect(root.get("t").asText()).toBe(text);
      expect(hex(root.get("d").asData())).toBe(dataHex);
      if (limit === 1) {
        expectDepth(() => root.get("inner"));
        expectDepth(() => root.get("texts"));
        continue;
      }
      const inner = root.get("inner").asStruct();
      expect(inner.get("t").asText()).toBe("def");
      expect(inner.get("n").asNumber()).toBe(3);
      if (limit === 2) {
        expectDepth(() => inner.get("child"));
      } else {
        expect(inner.get("child").asStruct().get("t").asText()).toBe("nest");
      }
      const texts = root.get("texts").asList();
      expect(texts.size()).toBe(2);
      expect(texts.get(0).asText()).toBe("a");
      expect(texts.get(1).asText()).toBe("b");
    }
  }

  test("static readers at limits 1..5", () => {
    checkStatic(live, "hi", "6162");
    checkStatic(blank, "", "");
  });

  test("dynamic readers at limits 1..5", () => {
    checkDynamic(live, "hi", "6162");
    checkDynamic(blank, "", "");
  });

  test("root composite lists match C++ at the list's own level", () => {
    expect(openList(rootTexts, 1).listGetText(0)).toBe("hi");
    expect(openList(rootTexts, 2).listGetText(0)).toBe("hi");
    expect(new DynamicListReader(compTexts, openList(rootTexts, 1)).get(0).asText()).toBe("hi");
    expectDepth(() => openList(rootLol, 1).listGetPointerElement(0));
    const inner = openList(rootLol, 2).listGetPointerElement(0);
    expect(inner.listGetText(0)).toBe("hi");
    expect(
      new DynamicListReader(lolList, openList(rootLol, 2)).get(0).asList().get(0).asText(),
    ).toBe("hi");
  });

  test("composite elements under a root do not take an extra level", () => {
    const at1 = open(filled, 1);
    expect(gen.Holder_getAny(at1).asText()).toBe("z");
    expectDepth(() => gen.Holder_getCompTexts(at1));
    expectDepth(() => gen.Holder_getNums(at1));
    expectDepth(() => gen.Holder_getLol(at1));

    for (const limit of [2, 3, 4] as const) {
      const root = open(filled, limit);
      expect(gen.Holder_getAny(root).asText()).toBe("z");
      expect(gen.Holder_getCompTextsAt(root, 0)).toBe("c0");
      expect(gen.Holder_getNums(root).listGetU32(0)).toBe(42);
      expect(gen.Holder_getTextsAt(root, 0)).toBe("p0");
      const dyn = new DynamicStructReader(holder, root);
      expect(dyn.get("any").asAnyPointer().asText()).toBe("z");
      expect(dyn.get("compTexts").asList().get(0).asText()).toBe("c0");
      expect(dyn.get("nums").asList().get(0).asInt32()).toBe(42);
      expect(dyn.get("texts").asList().get(0).asText()).toBe("p0");
      if (limit === 2) {
        expectDepth(() => gen.Holder_getLolAt(root, 0));
        expectDepth(() => dyn.get("lol").asList().get(0));
        // A struct element still spends the level a primitive element does not.
        expectDepth(() => gen.Holder_getNums(root).listGetStruct(0));
      } else {
        expect(gen.Holder_getLolAt(root, 0).listGetText(0)).toBe("b");
        expect(dyn.get("lol").asList().get(0).asList().get(0).asText()).toBe("b");
      }
    }
  });

  test("a number from a list with wider elements does not take a level", () => {
    const b = new MessageBuilder();
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    b.initRoot(0, 1).initPrimList(0, ElemSize.FourBytes, 2, 4, bytes);
    const list = open(b.toFlat(), 2).getP(0);
    expect(list.listGetU8(1)).toBe(5);
    expect(list.listGetU16(1)).toBe(0x0605);
    expect(list.listGetU32(1)).toBe(0x08070605);
    expectDepth(() => list.listGetStruct(1));
  });

  test("a null struct then a nested default is not charged at the null", () => {
    const blankWrap = emptyStruct(1);
    expectDepth(() => gen.WrapD_getMid(open(blankWrap, 1)));
    expectDepth(() => new DynamicStructReader(wrapD, open(blankWrap, 1)).get("mid"));
    for (const limit of [2, 3, 4] as const) {
      const mid = gen.WrapD_getMid(open(blankWrap, limit));
      expect(gen.MidD_getTail(mid)).toBe("t");
      const next = gen.NodeD_getNext(gen.MidD_getNode(mid));
      expect(gen.NodeD_getName(next)).toBe("a");
      expect(gen.NodeD_getName(gen.NodeD_getNext(next))).toBe("b");
      const dyn = new DynamicStructReader(wrapD, open(blankWrap, limit)).get("mid").asStruct();
      expect(dyn.get("tail").asText()).toBe("t");
      const dynNext = dyn.get("node").asStruct().get("next").asStruct();
      expect(dynNext.get("name").asText()).toBe("a");
      expect(dynNext.get("next").asStruct().get("name").asText()).toBe("b");
    }
  });

  test("a null field adopts its schema default without a level", () => {
    for (const limit of [1, 2] as const) {
      const node = gen.WrapBare_getNode(open(emptyStruct(1), limit));
      expect(gen.NodeBare_getName(gen.NodeBare_getNext(node))).toBe("from-schema");
      const dyn = new DynamicStructReader(wrapBare, open(emptyStruct(1), limit));
      expect(dyn.get("node").asStruct().get("next").asStruct().get("name").asText()).toBe(
        "from-schema",
      );
    }
  });

  test("a pointer past the section is unlimited before the check", () => {
    for (const limit of [1, 2] as const) {
      const root = open(aged, limit);
      expect(gen.Fresh_getN(root)).toBe(1);
      const inner = gen.Fresh_getInner(root);
      expect(gen.Inner_getT(inner)).toBe("def");
      expect(gen.Inner_getT(gen.Inner_getChild(inner))).toBe("nest");
      const dyn = new DynamicStructReader(fresh, root).get("inner").asStruct();
      expect(dyn.get("t").asText()).toBe("def");
      expect(dyn.get("child").asStruct().get("t").asText()).toBe("nest");
    }
  });

  test("a getter written the old way still returns the shared default", () => {
    const built = new MessageBuilder();
    built.initRoot(1, 0).setU32(0, 7);
    const shared = Message.fromFlat(built.toFlat()).root();
    const oldGet = (ptr: Ptr): Ptr => {
      const p = ptr.getP(0, "struct");
      return p.kind === PtrKind.Null ? shared : p;
    };
    expect(oldGet(open(emptyStruct(1), 1)).getU32(0)).toBe(7);
    const liveBuilder = new MessageBuilder();
    liveBuilder.initRoot(0, 1).initStruct(0, 1, 0).setU32(0, 9);
    const liveRoot = Message.fromFlat(liveBuilder.toFlat(), { depthLimit: 64 }).root();
    expect(oldGet(liveRoot).getU32(0)).toBe(9);
  });

  test("one default view is reused, and a different depth is a different pointer", () => {
    const root = open(blank, 8);
    const first = gen.Holder_getInner(root);
    const child = gen.Inner_getChild(first);
    expect(first.msg).not.toBe(root.msg);
    expect(first).not.toBe(child);
    expect(first.depth).not.toBe(child.depth);
    const left = root.msg.traversalLeft;
    for (let i = 0; i < 100; i++) gen.Inner_getT(gen.Inner_getChild(first));
    expect(root.msg.traversalLeft).toBe(left);

    const sample = new MessageBuilder();
    sample.initRoot(1, 0).setU32(0, 7);
    const fallback = Message.fromFlat(sample.toFlat()).root();
    const shallow = open(emptyStruct(1), 8).readStructPointer(0, fallback);
    const chain = new MessageBuilder();
    chain.initRoot(0, 1).initStruct(0, 0, 1);
    const mid = Message.fromFlat(chain.toFlat(), { depthLimit: 8 }).root().readStructPointer(0);
    const deep = mid.readStructPointer(0, fallback);
    expect(shallow).not.toBe(deep);
    expect(shallow.depth).toBe(1);
    expect(deep.depth).toBe(2);
    expect(shallow.msg).toBe(deep.msg);

    const gc = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
    gc?.(true);
    const before = process.memoryUsage().heapUsed;
    const kept: Ptr[] = new Array(50_000);
    for (let i = 0; i < kept.length; i++) kept[i] = gen.Holder_getInner(root);
    gc?.(true);
    const growth = process.memoryUsage().heapUsed - before;
    expect(kept[0]).toBe(first);
    expect(kept[kept.length - 1]).toBe(first);
    console.log(`nest-default-bytes ${growth}`);
    expect(growth).toBeLessThan(1_500_000);
  });
});
