/**
 * get, disown, adopt and a reader get on every pointer field and pointer list
 * element kind of `Holder` (pointer-kinds.capnp), holding every pointer kind:
 * null, struct, byte list, composite list, capability, a byte list without
 * NUL, an empty byte list, and a struct or byte list behind a far or a
 * double-far pointer.
 *
 * golden/pointer-kinds-161.txt holds one line per case,
 * `target<TAB>kind<TAB>op<TAB>OK<TAB>value[<TAB>has=0|1]` or
 * `target<TAB>kind<TAB>op<TAB>ERR<TAB>description`, with a NUL in a
 * description written as `\x00`. It is the output of
 * pointer-kinds-oracle.c++ linked against Cap'n Proto C++ 1.6.1, and
 * golden/pointer-kinds.cgr.bin is `capnp compile -o- pointer-kinds.capnp`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BuilderPointer,
  DynamicStruct,
  type DynamicValueBuilder,
  type DynamicValueReader,
  DynamicValueType,
  ElemSize,
  MessageBuilder,
  SchemaLoader,
  WireKind,
  wpFarTwo,
  wpKind,
  wpMakeCap,
  wpMakeStruct,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Root = loader.resolveStruct("Root");
const Holder = loader.resolveStruct("Holder");
const expected = readFileSync(join(golden, "pointer-kinds-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0);

const FIELDS = ["s", "l", "ls", "t", "d", "i", "a", "sd", "td", "dd"];
const ELEMS = ["ll", "lt", "ldd", "li"];
const KINDS = [
  "null",
  "struct",
  "list",
  "clist",
  "cap",
  "far-struct",
  "far-list",
  "dfar-struct",
  "dfar-list",
  "list-nonul",
  "list-empty",
] as const;
type Kind = (typeof KINDS)[number];
const OPS = ["get", "disown", "adopt", "rget"] as const;

const ascii = (s: string) => new TextEncoder().encode(s);

function describeValue(value: DynamicValueBuilder | DynamicValueReader): string {
  const v = "asReader" in value ? value.asReader() : value;
  switch (v.getType()) {
    case DynamicValueType.STRUCT: {
      const s = v.asStruct();
      return `struct(a=${s.get("a").asBigInt()},t=${s.get("t").asText()})`;
    }
    case DynamicValueType.LIST:
      return `list(n=${v.asList().size()})`;
    case DynamicValueType.TEXT:
      return `text(${v.asText()})`;
    case DynamicValueType.DATA:
      return `data(${Buffer.from(v.asData()).toString("hex")})`;
    case DynamicValueType.CAPABILITY:
      return "cap";
    case DynamicValueType.ANY_POINTER:
      return "any";
    default:
      return "other";
  }
}

/** Root, h and donor, and a 1-element list in each list field of both. */
function skeleton(b: MessageBuilder): DynamicStruct.Builder {
  const root = DynamicStruct.initRoot(b, Root);
  const h = root.init("h").asStruct();
  const donor = root.init("donor").asStruct();
  for (const holder of [h, donor]) for (const name of ELEMS) holder.init(name, 1);
  return root;
}

const SKELETON_WORDS = (() => {
  const b = new MessageBuilder();
  skeleton(b);
  return b.segmentWords(0);
})();

/** Write a body of `words` words and point `slot` at it. */
function point(
  b: MessageBuilder,
  slot: BuilderPointer,
  words: number,
  far: "near" | "far" | "dfar",
  write: (seg: number, word: number) => void,
  link: (seg: number, word: number) => void,
): void {
  const body = b.allocWords(words);
  write(body.seg, body.word);
  if (far === "near") expect(body.seg).toBe(slot.seg);
  else expect(body.seg).not.toBe(slot.seg);
  if (far === "dfar") {
    const rest = b.segmentWords(body.seg);
    const left = SKELETON_WORDS - rest;
    if (left > 0) b.allocWords(left);
  }
  link(body.seg, body.word);
  const w = b.loadW(slot.seg, slot.word);
  if (far !== "near") {
    expect(wpKind(w)).toBe(WireKind.Far);
    expect(wpFarTwo(w)).toBe(far === "dfar");
  }
}

function fill(b: MessageBuilder, slot: BuilderPointer, kind: Kind): void {
  const far = kind.startsWith("dfar") ? "dfar" : kind.startsWith("far") ? "far" : "near";
  const bytes = (data: number[]) => (seg: number, word: number) => {
    b.segBytes(seg).set(data, word * 8);
  };
  const list = (count: number) => (seg: number, word: number) =>
    b.writeListPtr(slot.seg, slot.word, seg, word, ElemSize.Byte, count);
  switch (kind) {
    case "null":
      return;
    case "cap":
      b.storeW(slot.seg, slot.word, wpMakeCap(b.injectCap({})));
      return;
    case "struct":
    case "far-struct":
    case "dfar-struct":
      point(
        b,
        slot,
        3,
        far,
        (seg, word) => {
          b.segBytes(seg)[word * 8] = 77;
          b.writeListPtr(seg, word + 1, seg, word + 2, ElemSize.Byte, 3);
          b.segBytes(seg).set(ascii("in"), (word + 2) * 8);
        },
        (seg, word) => b.writeStructPtr(slot.seg, slot.word, seg, word, 1, 1),
      );
      return;
    case "list":
    case "far-list":
    case "dfar-list":
      point(b, slot, 1, far, bytes([65, 0]), list(2));
      return;
    case "list-nonul":
      point(b, slot, 1, far, bytes([65, 66]), list(2));
      return;
    case "list-empty":
      point(b, slot, 0, far, () => {}, list(0));
      return;
    case "clist":
      point(
        b,
        slot,
        4,
        far,
        (seg, word) => {
          b.storeW(seg, word, wpMakeStruct(1, 1, 1));
          b.segBytes(seg)[(word + 1) * 8] = 77;
          b.writeListPtr(seg, word + 2, seg, word + 3, ElemSize.Byte, 3);
          b.segBytes(seg).set(ascii("in"), (word + 3) * 8);
        },
        (seg, word) => b.writeListPtr(slot.seg, slot.word, seg, word, ElemSize.Composite, 2),
      );
      return;
  }
}

function fillDonor(b: MessageBuilder, d: DynamicStruct.Builder): void {
  const s = d.init("s").asStruct();
  s.set("a", 1n);
  s.set("t", "ds");
  d.init("l", 1).asList().set(0, 9);
  d.init("ls", 1).asList().get(0).asStruct().set("a", 2n);
  d.set("t", "dt");
  d.set("d", Uint8Array.of(0xab));
  const i = d.sb.slot(Holder.getFieldByName("i").offset);
  b.storeW(i.seg, i.word, wpMakeCap(b.injectCap({})));
  b.initStructAt(d.sb.slot(Holder.getFieldByName("a").offset), 1, 1).setU8(0, 3);
  d.init("sd").asStruct().set("a", 4n);
  d.set("td", "dtd");
  d.set("dd", Uint8Array.of(0xcd));
  d.get("ll").asList().init(0, 1).asList().set(0, 7);
  d.get("lt").asList().set(0, "x");
  d.get("ldd").asList().set(0, Uint8Array.of(0xef));
  const li = b.resolveSlot(d.sb.slot(Holder.getFieldByName("li").offset));
  b.storeW(li.seg, li.word, wpMakeCap(b.injectCap({})));
}

/** A far kind needs the skeleton to fill the first segment. */
function newBuilder(kind: Kind): MessageBuilder {
  return kind.startsWith("far") || kind.startsWith("dfar")
    ? new MessageBuilder({ firstWords: SKELETON_WORDS, fixedSegmentGrowth: true })
    : new MessageBuilder();
}

function run(target: string, kind: Kind, op: (typeof OPS)[number]): string {
  const isElem = ELEMS.includes(target);
  const offset = Holder.getFieldByName(target).offset;
  const b = newBuilder(kind);
  const root = skeleton(b);
  const h = root.get("h").asStruct();
  const d = root.get("donor").asStruct();
  let slot = h.sb.slot(offset);
  if (isElem) {
    const l = b.resolveSlot(slot);
    slot = new BuilderPointer(b, l.seg, l.word);
  }
  fill(b, slot, kind);
  fillDonor(b, d);
  try {
    if (op === "rget") {
      const r = h.asReader();
      return `OK\t${describeValue(isElem ? r.get(target).asList().get(0) : r.get(target))}`;
    }
    if (isElem) {
      const list = h.get(target).asList();
      if (op === "get") return `OK\t${describeValue(list.get(0))}`;
      if (op === "disown") return `OK\t${describeValue(list.disown(0).getReader())}`;
      list.adopt(0, d.get(target).asList().disown(0));
      return "OK\tadopted";
    }
    let out: string;
    if (op === "get") out = `OK\t${describeValue(h.get(target))}`;
    else if (op === "disown") {
      const o = h.disown(target);
      out = `OK\t${o.getType() === DynamicValueType.ANY_POINTER ? "any" : describeValue(o.getReader())}`;
    } else {
      h.adopt(target, d.disown(target));
      out = "OK\tadopted";
    }
    return `${out}\thas=${h.has(target) ? 1 : 0}`;
  } catch (e) {
    return `ERR\t${(e as Error).message.replaceAll("\0", "\\x00")}`;
  }
}

describe("pointer fields and list elements opened through the dynamic API match capnp 1.6.1", () => {
  test("the golden file covers every case", () => {
    expect(expected.length).toBe((FIELDS.length + ELEMS.length) * KINDS.length * OPS.length);
  });

  for (const field of FIELDS) {
    test(`field ${field}`, () => {
      const got: string[] = [];
      for (const kind of KINDS) for (const op of OPS) got.push(`${field}\t${kind}\t${op}\t${run(field, kind, op)}`);
      expect(got).toEqual(expected.filter((line) => line.startsWith(`${field}\t`)));
    });
  }

  for (const list of ELEMS) {
    test(`element ${list}[0]`, () => {
      const got: string[] = [];
      for (const kind of KINDS) for (const op of OPS) got.push(`${list}[0]\t${kind}\t${op}\t${run(list, kind, op)}`);
      expect(got).toEqual(expected.filter((line) => line.startsWith(`${list}[0]\t`)));
    });
  }

  test("a failed get or disown leaves the message bytes unchanged", () => {
    let failures = 0;
    for (const target of [...FIELDS, ...ELEMS]) {
      for (const kind of KINDS) {
        for (const op of ["get", "disown"] as const) {
          const b = newBuilder(kind);
          const h = skeleton(b).get("h").asStruct();
          let slot = h.sb.slot(Holder.getFieldByName(target).offset);
          if (ELEMS.includes(target)) {
            const l = b.resolveSlot(slot);
            slot = new BuilderPointer(b, l.seg, l.word);
          }
          fill(b, slot, kind);
          const before = b.toFlat();
          const call = ELEMS.includes(target)
            ? () => (op === "get" ? h.get(target).asList().get(0) : h.get(target).asList().disown(0))
            : () => (op === "get" ? h.get(target) : h.disown(target));
          try {
            call();
          } catch {
            failures++;
            expect(b.toFlat()).toEqual(before);
          }
        }
      }
    }
    expect(failures).toBe(expected.filter((line) => /\t(get|disown)\tERR\t/.test(line)).length);
  });

  test("get on a null Text or Data field with a default writes the default", () => {
    const b = new MessageBuilder();
    const h = skeleton(b).get("h").asStruct();
    expect(h.has("td")).toBe(false);
    expect(h.get("td").asText()).toBe("dflt");
    expect(h.has("td")).toBe(true);
    const data = h.get("dd").asData();
    expect([...data]).toEqual([1, 2]);
    data[0] = 9;
    expect([...h.asReader().get("dd").asData()]).toEqual([9, 2]);
    const dflt = Holder.getFieldByName("dd").defaultValue;
    expect(dflt.which === "data" ? [...dflt.value] : []).toEqual([1, 2]);
  });
});
