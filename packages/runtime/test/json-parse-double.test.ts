/**
 * Recovering JSON decode of number tokens and float strings that
 * `kj::StringPtr::parseAs<double>` refuses, against Cap'n Proto 1.6.1.
 * The expectations come from `capnp::JsonCodec::decode` in a small C++
 * program built against 1.6.1 with a recording `kj::ExceptionCallback`:
 * C++ records the kj error and stores 0, and throws it without a callback.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  JsonCodec,
  type RecoverableReadError,
  SchemaLoader,
  type StructSchema,
  TextCodec,
} from "../src/index.ts";

const golden = join(dirname(fileURLToPath(import.meta.url)), "golden");
const sink = SchemaLoader.fromCgr(
  new Uint8Array(readFileSync(join(golden, "dynamic-kitchen.cgr.bin"))),
).resolveStruct("KitchenSink");
const holder = SchemaLoader.fromCgr(
  new Uint8Array(readFileSync(join(golden, "json-value.cgr.bin"))),
).resolveStruct("Holder");

const floating = (rest: string, s: string) =>
  `expected endPtr == s.end() [${rest} == ]; String does not contain valid floating number; s = ${s}`;

function codecFor(schema: StructSchema, onRecoverable?: (e: RecoverableReadError) => void) {
  const codec = new JsonCodec({ onRecoverable });
  codec.handleByAnnotation(schema);
  return codec;
}

function recover(schema: StructSchema, json: string) {
  const records: RecoverableReadError[] = [];
  const root = codecFor(schema, (e) => records.push(e)).decode(json, schema);
  return { root, records: records.map((e) => `${e.location} | ${e.description}`) };
}

describe("JsonCodec recovering parseAs<double> errors against C++ 1.6.1", () => {
  const tokens: [string, string, string, string, number | bigint][] = [
    ['{"f32": 1e}', "e", "1e", "f32", 0],
    ['{"f64": -1e-}', "e-", "-1e-", "f64", 0],
    ['{"f64": 1E+}', "E+", "1E+", "f64", 0],
    ['{"i8": 1e}', "e", "1e", "i8", 0],
    ['{"i64": 1E+}', "E+", "1E+", "i64", 0n],
    ['{"u16": 0.e}', "e", "0.e", "u16", 0],
  ];
  for (const [json, rest, s, field, value] of tokens) {
    test(`number token ${json}`, () => {
      const { root, records } = recover(sink, json);
      expect(records).toEqual([`kj/string.c++:595 | ${floating(rest, s)}`]);
      const got = root.get(field);
      expect(typeof value === "bigint" ? got.asBigInt() : got.asNumber()).toBe(value as number);
      expect(() => codecFor(sink).decode(json, sink)).toThrow(CapnpError);
    });
  }

  test("a number token in a list", () => {
    const { root, records } = recover(sink, '{"defaultNums": [1e, 2]}');
    expect(records).toEqual([`kj/string.c++:595 | ${floating("e", "1e")}`]);
    expect(root.get("defaultNums").asList().toArray().map((v) => v.asNumber())).toEqual([0, 2]);
  });

  test("number tokens in Value fields", () => {
    let r = recover(holder, '{"value": 1e}');
    expect(r.records).toEqual([`kj/string.c++:595 | ${floating("e", "1e")}`]);
    expect(new TextCodec().encode(r.root)).toBe(
      "(value = (number = 0), choice = (none = void), grp = (n = 0), flat = ())",
    );
    r = recover(holder, '{"values": [1e-, 2]}');
    expect(r.records).toEqual([`kj/string.c++:595 | ${floating("e-", "1e-")}`]);
    expect(new TextCodec().encode(r.root)).toBe(
      "(values = [(number = 0), (number = 2)], choice = (none = void), grp = (n = 0), flat = ())",
    );
    r = recover(holder, '{"value": {"a": -2E+}}');
    expect(r.records).toEqual([`kj/string.c++:595 | ${floating("E+", "-2E+")}`]);
    expect(new TextCodec().encode(r.root)).toBe(
      '(value = (object = [(name = "a", value = (number = 0))]), choice = (none = void), grp = (n = 0), flat = ())',
    );
    expect(() => codecFor(holder).decode('{"value": 1e}', holder)).toThrow(CapnpError);
  });

  const strings: [string, string, string][] = [
    ["f32", "abc", floating("abc", "abc")],
    ["f64", "1e", floating("e", "1e")],
    ["f64", "1,5", floating(",5", "1,5")],
    ["f64", "0x", floating("x", "0x")],
    ["f64", "nan(", floating("(", "nan(")],
    ["f64", " ", floating(" ", " ")],
    ["f64", "infin", floating("in", "infin")],
    ["f64", "1e5x", floating("x", "1e5x")],
  ];
  for (const [field, quoted, description] of strings) {
    test(`float string ${field} ${JSON.stringify(quoted)}`, () => {
      const json = JSON.stringify({ [field]: quoted });
      const { root, records } = recover(sink, json);
      expect(records).toEqual([`kj/string.c++:595 | ${description}`]);
      expect(root.get(field).asNumber()).toBe(0);
      expect(() => codecFor(sink).decode(json, sink)).toThrow(CapnpError);
    });
  }

  test("an empty float string", () => {
    const { root, records } = recover(sink, '{"f32": ""}');
    expect(records).toEqual([
      "kj/string.c++:591 | expected s != nullptr [ != nullptr]; String does not contain valid number; s = ",
    ]);
    expect(root.get("f32").asNumber()).toBe(0);
  });

  // The JSON tokenizer checks of C++ 1.6.1 are KJ_REQUIRE and KJ_FAIL_REQUIRE
  // without a recovery block, which throw even with a callback installed.
  // One input per check, with its json.c++ line.
  const fatal: [number, string][] = [
    [590, "-a"],
    [542, "-"],
    [572, "nul"],
    [575, "nulx"],
    [650, "x"],
    [566, '{"value": 01}'],
    [774, '{"after": "\\q"}'],
    [830, '{"after": "\\u12"}'],
    [857, '{"after": "a"}}'],
    [638, ""],
    [547, '{"after": "\\u'],
  ];
  for (const [line, json] of fatal) {
    test(`tokenizer check at json.c++:${line} throws with a handler: ${JSON.stringify(json)}`, () => {
      const records: RecoverableReadError[] = [];
      expect(() => codecFor(holder, (e) => records.push(e)).decode(json, holder)).toThrow(CapnpError);
      expect(records).toEqual([]);
    });
  }

  test("decoding continues after the error", () => {
    const { root, records } = recover(sink, '{"f32": "1e", "i8": 7}');
    expect(records).toHaveLength(1);
    expect(root.get("f32").asNumber()).toBe(0);
    expect(root.get("i8").asNumber()).toBe(7);
  });
});
