/**
 * List-element reads checked against `capnp` 1.6.1 encode/decode.
 * Promotions and Bool-to-data cells are schema mismatches there.
 * Demotions, struct upgrades, and Bool views of data lists succeed.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapnpError } from "../src/kinds.ts";
import { DynamicList, ListSchema, Message, Type } from "../src/index.ts";

function hasCapnp(): boolean {
  return spawnSync("capnp", ["--version"], { encoding: "utf8" }).status === 0;
}

const dir = mkdtempSync(join(tmpdir(), "capnp-listev-"));

const FILE_IDS: Record<string, string> = {
  u8: "0x81b2c3d4e5f60711",
  u16: "0x81b2c3d4e5f60712",
  u32: "0x81b2c3d4e5f60713",
  u64: "0x81b2c3d4e5f60714",
  f64: "0x81b2c3d4e5f60715",
  bool: "0x81b2c3d4e5f60716",
  text: "0x81b2c3d4e5f60717",
  void: "0x81b2c3d4e5f60718",
  s8: "0x81b2c3d4e5f60719",
  sp: "0x81b2c3d4e5f6071a",
  i8s: "0x81b2c3d4e5f6071b",
  i16s: "0x81b2c3d4e5f6071c",
  i32s: "0x81b2c3d4e5f6071d",
  i64s: "0x81b2c3d4e5f6071e",
  f32s: "0x81b2c3d4e5f6071f",
};

function schema(name: string, body: string): string {
  const path = join(dir, `${name}.capnp`);
  writeFileSync(path, `@${FILE_IDS[name]};\n${body}\n`);
  return path;
}

const schemas: Record<string, string> = {
  u8: schema("u8", "struct Root { nums @0 :List(UInt8); }"),
  u16: schema("u16", "struct Root { nums @0 :List(UInt16); }"),
  u32: schema("u32", "struct Root { nums @0 :List(UInt32); }"),
  u64: schema("u64", "struct Root { nums @0 :List(UInt64); }"),
  f64: schema("f64", "struct Root { nums @0 :List(Float64); }"),
  bool: schema("bool", "struct Root { nums @0 :List(Bool); }"),
  text: schema("text", "struct Root { nums @0 :List(Text); }"),
  void: schema("void", "struct Root { nums @0 :List(Void); }"),
  s8: schema("s8", "struct S { v @0 :UInt8; }\nstruct Root { nums @0 :List(S); }"),
  sp: schema("sp", "struct S { v @0 :Text; }\nstruct Root { nums @0 :List(S); }"),
  i8s: schema("i8s", "struct Root { nums @0 :List(Int8); }"),
  i16s: schema("i16s", "struct Root { nums @0 :List(Int16); }"),
  i32s: schema("i32s", "struct Root { nums @0 :List(Int32); }"),
  i64s: schema("i64s", "struct Root { nums @0 :List(Int64); }"),
  f32s: schema("f32s", "struct Root { nums @0 :List(Float32); }"),
};

function encode(which: string, text: string): Uint8Array {
  const r = spawnSync("capnp", ["encode", schemas[which]!, "Root"], {
    input: text,
  });
  expect(r.status).toBe(0);
  return new Uint8Array(r.stdout as Uint8Array);
}

function decode(which: string, bytes: Uint8Array): { ok: boolean; text: string } {
  const r = spawnSync("capnp", ["decode", schemas[which]!, "Root"], {
    input: bytes,
    encoding: "utf8",
  });
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  return { ok: r.status === 0, text };
}

function rootList(bytes: Uint8Array) {
  return Message.fromFlat(bytes).root().getP(0);
}

function expectSchema(fn: () => unknown): void {
  try {
    fn();
    throw new Error("expected SCHEMA");
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    expect((e as CapnpError).code).toBe("SCHEMA");
  }
}

describe.skipIf(!hasCapnp())("list evolution against capnp 1.6.1", () => {
  test("promotions and bool-to-data fail; demotions and data-to-bool succeed", () => {
    const u8 = encode("u8", "(nums = [1, 2, 5])");
    expect(decode("u16", u8).ok).toBe(false);
    expect(decode("u32", u8).ok).toBe(false);
    expect(decode("text", u8).ok).toBe(false);
    expectSchema(() => rootList(u8).listGetU16(0));
    expectSchema(() => rootList(u8).listGetU32(0));
    expectSchema(() => rootList(u8).listGetText(0));

    const asBool = decode("bool", u8);
    expect(asBool.ok).toBe(true);
    expect(asBool.text).toContain("true");
    const bits = rootList(u8);
    expect(bits.listGetBool(0)).toBe(true);
    expect(bits.listGetBool(1)).toBe(false);
    expect(bits.listGetBool(2)).toBe(false);

    const u16 = encode("u16", "(nums = [0xcdef, 0x1234])");
    const demoted = decode("u8", u16);
    expect(demoted.ok).toBe(true);
    expect(demoted.text).toContain("239");
    expect(rootList(u16).listGetU8(0)).toBe(0xef);
    expect(rootList(u16).listGetU8(1)).toBe(0x34);
    expect(decode("u32", u16).ok).toBe(false);
    expect(decode("u64", u16).ok).toBe(false);
    expectSchema(() => rootList(u16).listGetU32(0));
    expectSchema(() => rootList(u16).listGetF64(0));

    const flags = encode("bool", "(nums = [true, false, true, true])");
    expect(decode("bool", flags).ok).toBe(true);
    expect(decode("u8", flags).ok).toBe(false);
    expect(decode("void", flags).ok).toBe(false);
    expect(decode("s8", flags).ok).toBe(false);
    expectSchema(() => rootList(flags).listGetU8(0));
    expectSchema(() => rootList(flags).listGetU64(0));
    expectSchema(() => rootList(flags).listGetText(0));
    expect(rootList(flags).listGetBool(2)).toBe(true);

    const wide = encode("u32", "(nums = [0x89abcdef, 1])");
    expect(decode("u8", wide).ok).toBe(true);
    expect(decode("u64", wide).ok).toBe(false);
    expect(decode("bool", wide).ok).toBe(true);
    expect(rootList(wide).listGetU16(0)).toBe(0xcdef);
    expectSchema(() => rootList(wide).listGetU64(0));
    expect(rootList(wide).listGetBool(0)).toBe(true);

    const words = encode("text", '(nums = ["foo", "bar"])');
    expect(decode("text", words).ok).toBe(true);
    expect(decode("u8", words).ok).toBe(false);
    expect(decode("bool", words).ok).toBe(false);
    expect(rootList(words).listGetText(0)).toBe("foo");
    expectSchema(() => rootList(words).listGetU8(0));
    expectSchema(() => rootList(words).listGetBool(0));

    const blanks = encode("void", "(nums = [void, void, void])");
    expect(decode("u8", blanks).ok).toBe(false);
    expect(decode("bool", blanks).ok).toBe(false);
    expect(decode("s8", blanks).ok).toBe(true);
    expectSchema(() => rootList(blanks).listGetU8(0));
    expectSchema(() => rootList(blanks).listGetBool(0));
    expect(rootList(blanks).listGetStruct(1).getU8(0, 7)).toBe(7);
  });

  test("struct lists match capnp primitive and pointer downgrades", () => {
    const s8 = encode("s8", "(nums = [(v = 1), (v = 2)])");
    expect(decode("u8", s8).ok).toBe(true);
    expect(decode("u16", s8).ok).toBe(true);
    expect(decode("u64", s8).ok).toBe(true);
    expect(decode("bool", s8).ok).toBe(false);
    expect(decode("text", s8).ok).toBe(false);
    expect(rootList(s8).listGetU8(0)).toBe(1);
    expect(rootList(s8).listGetU16(1)).toBe(2);
    expect(rootList(s8).listGetU64(0)).toBe(1n);
    expectSchema(() => rootList(s8).listGetBool(0));
    expectSchema(() => rootList(s8).listGetText(0));

    const sp = encode("sp", '(nums = [(v = "hi"), (v = "yo")])');
    expect(decode("text", sp).ok).toBe(true);
    expect(decode("u8", sp).ok).toBe(false);
    expect(decode("bool", sp).ok).toBe(false);
    expect(rootList(sp).listGetText(0)).toBe("hi");
    expect(rootList(sp).listGetText(1)).toBe("yo");
    expectSchema(() => rootList(sp).listGetU32(0));
    expectSchema(() => rootList(sp).listGetBool(0));

    const pi = encode("f64", "(nums = [3.5, -1])");
    expect(decode("f64", pi).ok).toBe(true);
    expect(decode("u32", pi).ok).toBe(true);
    expect(decode("u16", pi).ok).toBe(true);
    expect(rootList(pi).listGetF64(0)).toBeCloseTo(3.5);
    expect(rootList(pi).listGetF64(1)).toBeCloseTo(-1);
    // 3.5 and -1.0 are 8-byte values whose low halves are zero.
    expect(rootList(pi).listGetU32(0)).toBe(0);
    expect(rootList(pi).listGetU16(1)).toBe(0);
    const narrow = encode("u32", "(nums = [1, 2])");
    expect(decode("f64", narrow).ok).toBe(false);
    expectSchema(() => rootList(narrow).listGetF64(0));
  });

  test("signed list values are sign-extended by the dynamic API and unsigned getters return the wire bits", () => {
    const i8 = encode("i8s", "(nums = [-5, 2])");
    expect(decode("i8s", i8).text).toContain("-5");
    const i8List = rootList(i8);
    const i8Dyn = new DynamicList.Reader(ListSchema.of(Type.INT8), i8List);
    expect(i8Dyn.get(0).asInt8()).toBe(-5);
    expect(i8Dyn.get(1).asInt8()).toBe(2);
    expect(i8List.listGetU8(0)).toBe((-5) & 0xff);
    expect(i8List.listGetU8(1)).toBe(2);

    const i16 = encode("i16s", "(nums = [-300, 4])");
    expect(decode("i16s", i16).text).toContain("-300");
    const i16List = rootList(i16);
    const i16Dyn = new DynamicList.Reader(ListSchema.of(Type.INT16), i16List);
    expect(i16Dyn.get(0).asInt16()).toBe(-300);
    expect(i16Dyn.get(1).asInt16()).toBe(4);
    expect(i16List.listGetU16(0)).toBe((-300) & 0xffff);
    expect(i16List.listGetU16(1)).toBe(4);

    const i32 = encode("i32s", "(nums = [-70000, 8])");
    expect(decode("i32s", i32).text).toContain("-70000");
    const i32List = rootList(i32);
    const i32Dyn = new DynamicList.Reader(ListSchema.of(Type.INT32), i32List);
    expect(i32Dyn.get(0).asInt32()).toBe(-70000);
    expect(i32Dyn.get(1).asInt32()).toBe(8);
    expect(i32List.listGetU32(0)).toBe((-70000) >>> 0);
    expect(i32List.listGetU32(1)).toBe(8);

    const i64 = encode("i64s", "(nums = [-9007199254740993, 9])");
    expect(decode("i64s", i64).text).toContain("-9007199254740993");
    const i64List = rootList(i64);
    const i64Dyn = new DynamicList.Reader(ListSchema.of(Type.INT64), i64List);
    expect(i64Dyn.get(0).asInt64()).toBe(-9007199254740993n);
    expect(i64Dyn.get(1).asInt64()).toBe(9n);
    expect(i64List.listGetU64(0)).toBe(BigInt.asUintN(64, -9007199254740993n));
    expect(i64List.listGetU64(1)).toBe(9n);
  });

  test("a Float32 list is read through the dynamic API", () => {
    const bytes = encode("f32s", "(nums = [1.5, -2])");
    const text = decode("f32s", bytes);
    expect(text.ok).toBe(true);
    expect(text.text).toContain("1.5");
    expect(text.text).toContain("-2");
    const list = rootList(bytes);
    expect(list.listGetF32(0)).toBe(1.5);
    expect(list.listGetF32(1)).toBe(-2);
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, 1.5, true);
    const low = view.getUint32(0, true);
    view.setFloat32(0, -2, true);
    const high = view.getUint32(0, true);
    expect(list.listGetU32(0)).toBe(low);
    expect(list.listGetU32(1)).toBe(high);
    const dyn = new DynamicList.Reader(ListSchema.of(Type.FLOAT32), list);
    expect(dyn.get(0).asFloat32()).toBeCloseTo(1.5);
    expect(dyn.get(1).asFloat32()).toBeCloseTo(-2);
    expectSchema(() => list.listGetF64(0));
  });
});
