/** Rows recorded by a Cap'n Proto 1.4.0 program. */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  DynamicCapability,
  ElemSize,
  Message,
  MessageBuilder,
  Orphan,
  PtrKind,
  SchemaLoader,
  StructBuilder,
  initDynamicRoot,
  wpMakeCap,
  wpMakeFar,
  wpMakeStruct,
} from "../src/index.ts";

const holder = SchemaLoader.fromCgr(
  new Uint8Array(readFileSync(new URL("./golden/capability-fields.cgr.bin", import.meta.url))),
).resolveStruct("CapHolder");
const pingField = holder.findFieldByName("ping")!;
const pingType = pingField.getType().asInterface();

const capMsg = (i: number, n: number): string =>
  `expected index < capTable.size() [${i} < ${n}]; Invalid capability descriptor in message.`;
const CAP = capMsg(0, 0);
const BAD = "Message contained invalid capability pointer.";
const MARK = Buffer.from("1111111111111111", "hex");

function snap(b: MessageBuilder): Buffer {
  return Buffer.concat(b.segs.map((s) => Buffer.from(s.data.subarray(0, s.words * 8))));
}
function read(b: MessageBuilder) {
  return Message.fromFlat(b.toFlat()).root();
}
function plant(): { b: MessageBuilder; root: StructBuilder } {
  return plantCap(0, 0);
}
function plantCap(index: number, slots: number): { b: MessageBuilder; root: StructBuilder } {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 1);
  while (b.capSlots.length < slots) b.capSlots.push(null);
  b.storeW(root.seg, root.word, wpMakeCap(index));
  return { b, root };
}
function outOfRange(index: number, slots: number): void {
  const { b, root } = plantCap(index, slots);
  throwsSame(b, () => root.clearPointer(0), capMsg(index, slots));
  throwsSame(b, () => root.setText(0, "NEWTEXT"), capMsg(index, slots));
  expect(b.loadW(root.seg, root.word)).toBe(wpMakeCap(index));
  expect(snap(b).includes("NEWTEXT")).toBe(false);
}
function throwsSame(b: MessageBuilder, fn: () => void, msg: string): void {
  const before = snap(b);
  expect(fn).toThrow(msg);
  expect(snap(b).equals(before)).toBe(true);
}
function secretCopy(index: number, slots?: unknown[]): {
  b: MessageBuilder;
  root: StructBuilder;
  cap: ReturnType<Message["root"]>;
} {
  const src = new MessageBuilder();
  const slot = src.initRoot(0, 1);
  src.storeW(slot.seg, slot.word, wpMakeCap(index));
  const msg = Message.fromFlat(src.toFlat()); if (slots) msg.capSlots = slots;
  const b = new MessageBuilder();
  const root = b.initRoot(0, 1); root.setText(0, "SECRET");
  return { b, root, cap: msg.root().getP(0) };
}
function big(es: number, ib: number, count: number, words: number, text: boolean): void {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 1);
  const list = root.initPrimList(0, es, count, ib);
  const last = list.word + words - 1;
  b.storeW(list.seg, list.word, 0x1111111111111111n);
  b.storeW(list.seg, last, 0x2222222222222222n);
  if (text) root.setText(0, "Z"); else root.clearPointer(0);
  expect([b.loadW(list.seg, list.word), b.loadW(list.seg, last)]).toEqual([0n, 0n]);
  if (text) expect(read(b).getText(0)).toBe("Z"); else expect(b.loadW(root.seg, root.word)).toBe(0n);
}
describe("clear and set zero the old object", () => {
  test("clear-text", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    root.setText(0, "HELLO"); root.setText(1, "KEEP"); root.clearPointer(0);
    expect(b.loadW(root.seg, root.word)).toBe(0n);
    expect(snap(b).includes("HELLO")).toBe(false);
    expect(read(b).getText(1)).toBe("KEEP");
  });
  test("clear-struct", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.initStruct(0, 1, 0).setU64(0, 0x1111111111111111n); root.clearPointer(0);
    expect(b.loadW(root.seg, root.word)).toBe(0n);
    expect(snap(b).includes(MARK)).toBe(false);
  });
  test("clear-far", () => {
    const b = new MessageBuilder({ firstWords: 2, fixedSegmentGrowth: true });
    const root = b.initRoot(0, 1);
    root.initStruct(0, 1, 0).setU64(0, 0x1111111111111111n);
    expect(b.segmentCount).toBe(2);
    root.clearPointer(0);
    expect([b.loadW(0, 1), b.loadW(1, 0), b.loadW(1, 1)]).toEqual([0n, 0n, 0n]);
  });
  test("set-text", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.setText(0, "SECRET"); root.setText(0, "NEWTEXT");
    expect(snap(b).includes("SECRET")).toBe(false);
    expect(read(b).getText(0)).toBe("NEWTEXT");
  });
  test("clear-planted", () => {
    const { b, root } = plant();
    throwsSame(b, () => root.clearPointer(0), CAP);
    expect(b.loadW(root.seg, root.word)).toBe(wpMakeCap(0));
  });
  test("set-index-2", () => setCap(2));
  test("set-index-2000000", () => setCap(2000000));
  test("settext-planted", () => {
    const { b, root } = plant();
    throwsSame(b, () => root.setText(0, "NEWTEXT"), CAP);
    expect(b.loadW(root.seg, root.word)).toBe(wpMakeCap(0)); expect(snap(b).includes("NEWTEXT")).toBe(false);
  });
  function setCap(index: number): void {
    const b = new MessageBuilder();
    const root = initDynamicRoot(b, holder);
    root.sb.setText(pingField.offset, "SECRET");
    root.set("label", "KEEP");
    root.set("ping", new DynamicCapability.Client(pingType, index));
    const word = root.sb.word + holder.dataWordCount + pingField.offset;
    expect(b.loadW(root.sb.seg, word)).toBe(0x3n); expect(b.capSlots.length).toBe(1);
    expect(snap(b).includes("SECRET")).toBe(false); expect(root.asReader().get("label").asText()).toBe("KEEP");
  }
  test("copy-none-table", () => {
    const { b, root, cap } = secretCopy(0);
    throwsSame(b, () => root.setP(0, cap), BAD); expect(snap(b).includes("SECRET")).toBe(true);
  });
  test("copy-empty", () => {
    const { b, root, cap } = secretCopy(0, []);
    throwsSame(b, () => root.setP(0, cap), BAD); expect(snap(b).includes("SECRET")).toBe(true);
  });
  test("copy-none-slot", () => {
    const { b, root, cap } = secretCopy(0, [null]);
    throwsSame(b, () => root.setP(0, cap), BAD); expect(snap(b).includes("SECRET")).toBe(true);
  });
  test("copy-live-2", () => {
    const { b, root, cap } = secretCopy(2, [null, null, {}]);
    root.setP(0, cap);
    expect(b.loadW(root.seg, root.word)).toBe(0x3n); expect(snap(b).includes("SECRET")).toBe(false);
  });
  test("iscap-clear", () => {
    const { b, root } = plant();
    expect(b.resolveSlot(root.slot(0)).kind).toBe(PtrKind.Cap); throwsSame(b, () => root.clearPointer(0), CAP);
    expect(b.loadW(root.seg, root.word)).toBe(wpMakeCap(0));
  });
  test("iscap-settext", () => {
    const { b, root } = plant();
    expect(b.resolveSlot(root.slot(0)).kind).toBe(PtrKind.Cap); throwsSame(b, () => root.setText(0, "NEWTEXT"), CAP);
    expect(snap(b).includes("NEWTEXT")).toBe(false);
  });
  test("clear-ptrlist", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    const list = root.initPointerList(0, 2);
    new StructBuilder(b, list.seg, list.word, 0, 1).setText(0, "AAA");
    new StructBuilder(b, list.seg, list.word + 1, 0, 1).setText(0, "BBB");
    root.setText(1, "KEEP"); root.clearPointer(0);
    const raw = snap(b);
    expect(raw.includes("AAA") || raw.includes("BBB")).toBe(false);
    expect(read(b).getText(1)).toBe("KEEP");
  });
  test("clear-composite", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.initCompositeList(0, 1, 1, 0).setU64(0, 0x1111111111111111n); root.clearPointer(0);
    expect(b.loadW(root.seg, root.word)).toBe(0n);
    expect(snap(b).includes(MARK)).toBe(false);
  });
  test("set-struct", () => {
    const src = new MessageBuilder(); src.initRoot(1, 0).setU64(0, 0x42n);
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.setText(0, "SECRET"); root.setP(0, Message.fromFlat(src.toFlat()).root());
    expect(snap(b).includes("SECRET")).toBe(false);
    expect(read(b).getP(0).getU64(0)).toBe(0x42n);
  });
  test("adopt-5", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.adopt(0, Orphan.cap(b, 5)); expect(b.loadW(root.seg, root.word)).toBe(0x500000003n);
    expect(b.capSlots.length).toBe(0);
  });
  test("disown-adopt", () => {
    const b = new MessageBuilder();
    const root = initDynamicRoot(b, holder);
    root.set("ping", new DynamicCapability.Client(pingType, 4));
    root.sb.adopt(pingField.offset, root.sb.disown(pingField.offset));
    expect(b.loadW(root.sb.seg, root.sb.word + holder.dataWordCount + pingField.offset)).toBe(0x3n);
  });
  test("adopt-2-twice", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    root.adopt(0, Orphan.cap(b, 2)); root.adopt(1, Orphan.cap(b, 2));
    expect([b.loadW(root.seg, root.word), b.loadW(root.seg, root.word + 1)]).toEqual([0x200000003n, 0x200000003n]);
  });
  test("adopt-2-nested", () => {
    const b = new MessageBuilder();
    const inner = b.initRoot(0, 1).initStruct(0, 0, 1);
    inner.adopt(0, Orphan.cap(b, 2));
    expect(b.loadW(inner.seg, inner.word)).toBe(0x200000003n);
  });
  test("upgrade-cap", () => {
    const sink = SchemaLoader.fromCgr(new Uint8Array(readFileSync(new URL("./golden/dynamic-kitchen.cgr.bin", import.meta.url)))).resolveStruct("KitchenSink");
    const b = new MessageBuilder();
    const root = initDynamicRoot(b, sink);
    const small = root.sb.initStruct(sink.findFieldByName("defaultTag")!.offset, 0, 1);
    b.storeW(small.seg, small.word, wpMakeCap(b.injectCap({})));
    const up = root.get("defaultTag").asStruct().sb;
    expect([b.loadW(up.seg, up.word + up.dwords), b.capSlots.length]).toEqual([0x3n, 1]);
  });
  test("set-after-adopt", () => {
    const b = new MessageBuilder();
    const root = initDynamicRoot(b, holder);
    root.set("ping", new DynamicCapability.Client(pingType, 4));
    root.sb.adopt(pingField.offset, root.sb.disown(pingField.offset));
    root.set("ping", new DynamicCapability.Client(pingType, 7));
    expect(b.loadW(root.sb.seg, root.sb.word + holder.dataWordCount + pingField.offset)).toBe(0x100000003n);
  });
  test("clear-u64-33554432", () => big(ElemSize.EightBytes, 8, 33554432, 33554432, false));
  test("set-u64-33554432", () => big(ElemSize.EightBytes, 8, 33554432, 33554432, true));
  test("clear-u64-33554431", () => big(ElemSize.EightBytes, 8, 33554431, 33554431, false));
  test("set-u64-33554431", () => big(ElemSize.EightBytes, 8, 33554431, 33554431, true));
  test("clear-u16-268435456", () => big(ElemSize.TwoBytes, 2, 268435456, 67108864, false));
  test("set-u16-268435456", () => big(ElemSize.TwoBytes, 2, 268435456, 67108864, true));
  test("clear-nested", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    const inner = root.initStruct(0, 0, 2);
    inner.setText(0, "NESTED"); inner.setText(1, "KEEPB"); root.clearPointer(0); const raw = snap(b);
    expect(raw.includes("NESTED") || raw.includes("KEEPB")).toBe(false);
  });
  test("clear-index-1", () => outOfRange(1, 0));
  test("clear-index-5-size-5", () => outOfRange(5, 5));
  test("clear-index-4294967295", () => outOfRange(4294967295, 0));
  test("reader-cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "capbox-"));
    copyFileSync(new URL("../../../schema/capability-fields.capnp", import.meta.url), join(dir, "capability-fields.capnp"));
    const schema = join(dir, "box.capnp");
    writeFileSync(schema, "@0x9a1b2c3d4e5f6071;\nusing C = import \"capability-fields.capnp\";\nstruct Parent { note @0 :Text; child @1 :C.CapHolder; }\n");
    const cgr = spawnSync("capnp", ["compile", "-o-", schema]);
    expect(cgr.status).toBe(0);
    const loader = SchemaLoader.fromCgr(new Uint8Array(cgr.stdout));
    const parent = loader.resolveStruct("Parent");
    const box = loader.resolveStruct("CapHolder");
    const ping = box.findFieldByName("ping")!.getType().asInterface();
    const srcB = new MessageBuilder();
    const src = initDynamicRoot(srcB, box);
    src.set("label", "FROM");
    src.set("ping", new DynamicCapability.Client(ping, 4));
    const oldB = new MessageBuilder();
    const old = initDynamicRoot(oldB, box);
    old.set("label", "SECRET");
    const b = new MessageBuilder();
    const dst = initDynamicRoot(b, parent);
    dst.set("child", old.asReader());
    dst.set("child", src.asReader());
    const child = dst.get("child").asStruct();
    expect(child.get("label").asText()).toBe("FROM");
    const off = box.dataWordCount + box.findFieldByName("ping")!.offset;
    expect(b.loadW(child.sb.seg, child.sb.word + off)).toBe(0x3n);
    expect(b.capSlots.length).toBe(1);
    expect(snap(b).includes("SECRET")).toBe(false);
    expect(snap(b).includes("FROM")).toBe(true);
  });
  test("adopt-5-clear", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.adopt(0, Orphan.cap(b, 5));
    throwsSame(b, () => root.clearPointer(0), capMsg(5, 0));
    throwsSame(b, () => root.setText(0, "NEWTEXT"), capMsg(5, 0));
    expect(snap(b).includes("NEWTEXT")).toBe(false);
  });
  test("clear-cap-slot", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    b.storeW(root.seg, root.word, wpMakeCap(b.injectCap({})));
    root.clearPointer(0);
    expect(b.loadW(root.seg, root.word)).toBe(0n);
    expect(b.capSlots[0]).toBeNull();
  });
  test("far-pad-2-28", () => {
    const pad = 1 << 28;
    const b = new MessageBuilder({ firstWords: pad + 8 });
    const root = b.initRoot(2, 1);
    b.storeW(root.seg, root.word, 0x2222222222222222n);
    b.storeW(root.seg, root.word + 1, 0x3333333333333333n);
    const padWord = wpMakeStruct(pad, 1, 0);
    const far = wpMakeFar(false, pad, root.seg);
    b.storeW(root.seg, pad, padWord);
    b.storeW(root.seg, root.word + 2, far);
    expect(() => root.clearPointer(0)).toThrow("Message contained out-of-bounds pointer.");
    expect(b.loadW(root.seg, root.word)).toBe(0x2222222222222222n);
    expect(b.loadW(root.seg, root.word + 1)).toBe(0x3333333333333333n);
    expect(b.loadW(root.seg, pad)).toBe(padWord);
    expect(b.loadW(root.seg, root.word + 2)).toBe(far);
  });
});
