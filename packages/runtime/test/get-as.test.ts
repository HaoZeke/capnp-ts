/**
 * The target of the AnyPointer field `a` of `Holder` (pointer-kinds.capnp)
 * read with `DynamicValueReader.getAs` as each pointer type, with
 * `Message.onRecoverable` set ("rec") and without it ("strict").
 *
 * golden/get-as-161.txt is the output of get-as-oracle.c++ linked against
 * Cap'n Proto C++ 1.6.1, where the read is `AnyPointer::Reader::getAs<T>()`.
 * A SETUP line gives the segment in hex.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapnpError,
  DynamicStructReader,
  DynamicValueReader,
  ListSchema,
  Message,
  PtrKind,
  SchemaLoader,
  Type,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const Inner = loader.resolveStruct("Inner");
const Iface = Holder.getFieldByName("i").getType().asInterface();
const setups = new Map<string, Uint8Array>();
const expected: string[] = [];
for (const line of readFileSync(join(golden, "get-as-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") setups.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
  else expected.push(cols.slice(1).join("\t"));
}

const TARGETS = {
  Inner,
  Text: Type.TEXT,
  Data: Type.DATA,
  "List(UInt32)": ListSchema.of(Type.UINT32),
  "List(Inner)": ListSchema.of(Type.fromStruct(Inner)),
  Iface,
  AnyPointer: Type.ANY_POINTER,
} as const;

const TYPE_NAME: Record<number, string> = {
  [PtrKind.Null]: "null",
  [PtrKind.Struct]: "struct",
  [PtrKind.List]: "list",
  [PtrKind.Cap]: "cap",
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const describeError = (s: string) => s.replaceAll("\0", "\\0");

function summary(target: keyof typeof TARGETS, v: DynamicValueReader): string {
  switch (target) {
    case "Inner":
      return `struct(a=${v.asStruct().get("a").asBigInt()})`;
    case "Text":
      return `text(${hex(v.asTextBytes())})`;
    case "Data":
      return `data(${hex(v.asData())})`;
    case "List(UInt32)":
      return `list(${v.asList().toArray().map((e) => `${e.asNumber()},`).join("")})`;
    case "List(Inner)":
      return `list(${v.asList().toArray().map((e) => `${e.asStruct().get("a").asBigInt()},`).join("")})`;
    case "Iface":
      v.asCapability();
      return "cap";
    case "AnyPointer":
      return `any(${TYPE_NAME[v.getPointerType()]})`;
  }
}

function run(kase: string, mode: string, target: keyof typeof TARGETS): string {
  const msg = Message.fromSegments([setups.get(kase)!]);
  // The oracle reads with an empty capability table.
  msg.capSlots = [];
  const recs: string[] = [];
  if (mode === "rec") {
    msg.onRecoverable = (e) => recs.push(`REC\t${describeError(e.description)} @ ${e.location}`);
  }
  let out: string;
  try {
    const a = new DynamicStructReader(Holder, msg.root()).get("a");
    out = `OK\t${summary(target, a.getAs(TARGETS[target]))}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${describeError((e as Error).message)}`;
  }
  return [`${kase}\t${mode}\t${target}\t${out}`, ...recs].join("\t");
}

describe("DynamicValueReader.getAs like C++ 1.6.1 AnyPointer::Reader::getAs", () => {
  test("every pointer kind read as every pointer type, strict and recovering", () => {
    expect(expected.length).toBe(140);
    const got = expected.map((line) => {
      const [kase, mode, target] = line.split("\t");
      return run(kase!, mode!, target as keyof typeof TARGETS);
    });
    const mismatches = got.filter((line, i) => line !== expected[i]);
    expect(mismatches).toEqual([]);
  });

  test("Ptr.asText reads a resolved AnyPointer like getAs<Text>", () => {
    // `getAnyPointer` checks the bounds of the far-oob target before `asText` sees it.
    const rows = expected.filter((line) => {
      const [kase, , target] = line.split("\t");
      return target === "Text" && kase !== "far-oob";
    });
    expect(rows.length).toBe(18);
    const got = rows.map((line) => {
      const [kase, mode] = line.split("\t");
      const msg = Message.fromSegments([setups.get(kase!)!]);
      const recs: string[] = [];
      if (mode === "rec") {
        msg.onRecoverable = (e) => recs.push(`REC\t${describeError(e.description)} @ ${e.location}`);
      }
      let out: string;
      try {
        out = `OK\ttext(${hex(Buffer.from(msg.root().getAnyPointer(6).asText()))})`;
      } catch (e) {
        expect(e).toBeInstanceOf(CapnpError);
        out = `ERR\t${describeError((e as Error).message)}`;
      }
      return [`${kase}\t${mode}\tText\t${out}`, ...recs].join("\t");
    });
    expect(got.filter((line, i) => line !== rows[i])).toEqual([]);
  });

  test("getAs needs an AnyPointer value and a pointer type", () => {
    const msg = Message.fromSegments([setups.get("struct")!]);
    const h = new DynamicStructReader(Holder, msg.root());
    expect(() => h.get("t").getAs(Type.TEXT)).toThrow(CapnpError);
    expect(() => h.get("a").getAs(Type.UINT32)).toThrow(CapnpError);
  });
});
