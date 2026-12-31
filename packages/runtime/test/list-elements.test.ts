/**
 * Reads of capability and AnyPointer list elements of `Holder`
 * (list-elements.capnp), with `Message.onRecoverable` set ("rec") and
 * without it ("strict"). `li` is a List(Iface), `lc` a List(CapHolder) whose
 * elements hold a capability field, and `la` an AnyPointer field opened as a
 * List(AnyPointer).
 *
 * golden/list-elements-161.txt is the output of list-elements-oracle.c++
 * linked against Cap'n Proto C++ 1.6.1. A SETUP line gives the nesting limit,
 * the size of the capability table and each segment in hex ("-" for an empty
 * segment).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapnpError,
  DynamicListReader,
  DynamicStructReader,
  type DynamicValueReader,
  ListSchema,
  Message,
  PtrKind,
  SchemaLoader,
  Type,
  initDynamicRoot,
  MessageBuilder,
  targetSize,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "list-elements.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const Inner = loader.resolveStruct("Inner");
const ANY_LIST = ListSchema.of(Type.anyPointer());
const U8_LIST = ListSchema.of(Type.UINT8);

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
      segments: cols.slice(4).map((hex) => (hex === "-" ? new Uint8Array(0) : new Uint8Array(Buffer.from(hex, "hex")))),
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

function describeCap(v: DynamicValueReader): string {
  const c = v.asCapability();
  if (c.isNull) return "cap(null)";
  const index = c.getCapIndex();
  return index === null ? "cap(broken)" : `cap(${index})`;
}

function anyAs(v: DynamicValueReader): string {
  const type = v.getPointerType();
  if (type === PtrKind.Struct) {
    return `struct(a=${new DynamicStructReader(Inner, v.asAnyPointer()).get("a").asUInt64()})`;
  }
  if (type === PtrKind.List) return `list(${v.asAnyPointer().listLen()})`;
  return "skip";
}

function copyInto(v: DynamicValueReader): string {
  const dst = initDynamicRoot(new MessageBuilder(), Holder);
  dst.set("a", v);
  return `copied(${TYPE_NAME[dst.asReader().get("a").getPointerType()]})`;
}

function stepValue(d: DynamicStructReader, step: string): string {
  if (step.startsWith("li")) return describeCap(d.get("li").asList().get(Number(step.slice(2))));
  if (step.startsWith("lc")) {
    return describeCap(d.get("lc").asList().get(Number(step.slice(2))).asStruct().get("i"));
  }
  const elem = step.startsWith("la0");
  const list = () => new DynamicListReader(ANY_LIST, d.get("la").asAnyPointer());
  const any = () => (elem ? list().get(0) : d.get("a"));
  const op = step.slice(elem ? 3 : 1);
  switch (op) {
    case "":
      any();
      return "any";
    case "-type":
      return TYPE_NAME[any().getPointerType()]!;
    case "-has":
      return String(d.has("a"));
    case "-as":
      return anyAs(any());
    case "-size": {
      const size = targetSize(list().ptr, 0);
      return `words=${size.wordCount},caps=${size.capCount}`;
    }
    case "-u8":
      return `len=${new DynamicListReader(U8_LIST, any().asAnyPointer()).size()}`;
    case "-text":
      return `text(${any().asAnyPointer().asText()})`;
    case "-copy":
      return copyInto(any());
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
    out = `OK\t${stepValue(new DynamicStructReader(Holder, msg.root()), step)}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${(e as Error).message}`;
  }
  return [`${kase}\t${mode}\t${step}\t${out}`, ...recs].join("\t");
}

function check(cases: readonly string[], count: number, steps: (step: string) => boolean = () => true): void {
  const lines = expected.filter((line) => {
    const [kase, , step] = line.split("\t");
    return cases.includes(kase!) && steps(step!);
  });
  const got = lines.map((line) => {
    const [kase, mode, step] = line.split("\t");
    return run(kase!, mode!, step!);
  });
  expect(got.filter((line, i) => line !== lines[i])).toEqual([]);
  expect(got.length).toBe(count);
}

describe("list elements read like C++ 1.6.1", () => {
  test("a List(Iface) element and a capability field of a struct list element check the word and the cap table", () => {
    check(["li-ptr", "li-ptr-nocaps", "li-comp", "lc"], 36);
  });

  test("a far or double-far pointer to an empty segment points to an unknown segment", () => {
    check(["a-far-empty", "a-dfar-empty", "a-dpad-empty"], 18, (step) => step !== "a-copy");
  });

  test("a byte list behind an AnyPointer spends a nesting level when opened as a list or copied", () => {
    check(["a-bytes-depth", "a-far-bytes-depth", "a-struct-depth", "a-cap-depth"], 24);
    check(["a-far-empty", "a-dfar-empty", "a-dpad-empty"], 6, (step) => step === "a-copy");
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
      58,
    );
  });
});

describe("raw pointer accessors on list pointers", () => {
  test("Ptr.isNullP on a list Ptr is true for every index", () => {
    const word = (lo: number, hi: number) => {
      const b = new Uint8Array(8);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, lo >>> 0, true);
      dv.setUint32(4, hi >>> 0, true);
      return [...b];
    };
    // Root (0 data words, 3 pointers): a List(UInt32) of 2, a pointer list
    // [null, empty struct] and a struct list of 1 element (1 data word, 1 pointer).
    const seg = new Uint8Array([
      ...word(0, 3 << 16),
      ...word((2 << 2) | 1, 4 | (2 << 3)),
      ...word((2 << 2) | 1, 6 | (2 << 3)),
      ...word((3 << 2) | 1, 7 | (2 << 3)),
      ...word(7, 9),
      ...word(0, 0),
      ...word(0xfffffffc, 0),
      ...word(1 << 2, 1 | (1 << 16)),
      ...word(5, 0),
      ...word(0, 0),
    ]);
    const root = Message.fromSegments([seg]).root();
    const lists = [root.getP(0), root.getP(1), root.getP(2)];
    expect(lists.map((l) => l.kind)).toEqual([PtrKind.List, PtrKind.List, PtrKind.List]);
    for (const list of lists) {
      for (const index of [0, 1, 5, 99]) expect(list.isNullP(index)).toBe(true);
    }
  });
});
