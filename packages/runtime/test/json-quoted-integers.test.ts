/**
 * Integers written as JSON strings, against Cap'n Proto 1.6.1. The library
 * expectations come from `capnp::JsonCodec::decode` in a small C++ program
 * built against 1.6.1 (field value, or the exception description). The CLI
 * expectations come from
 * `capnp convert json:binary schema/dynamic-kitchen.capnp KitchenSink`
 * of 1.6.1, which writes the message and then reports the error.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import { CapnpError, DynamicStruct, JsonCodec, Message, SchemaLoader } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cgrPath = join(here, "golden", "dynamic-kitchen.cgr.bin");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(cgrPath)));
const sink = loader.resolveStruct("KitchenSink");

const invalid = (rest: string, s: string) =>
  `expected endPtr == s.end() [${rest} == ]; String does not contain valid number; s = ${s}`;
const erange = (s: string) => `expected errno != ERANGE [34 != 34]; Value out-of-range; s = ${s}`;

function decodeField(field: string, quoted: string): bigint | string {
  try {
    return new JsonCodec().decode(JSON.stringify({ [field]: quoted }), sink).get(field).asBigInt();
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    return (err as CapnpError).message;
  }
}

describe("JsonCodec quoted integers against C++ 1.6.1", () => {
  const cases: [string, string, bigint | string][] = [
    ["i8", "5", 5n],
    ["i16", "\t-5", -5n],
    ["i32", " +7", 7n],
    ["i32", "010", 10n],
    ["i64", "-0x10", -16n],
    ["u64", "0X1f", 31n],
    ["u64", " -1", 18446744073709551615n],
    ["u64", "-0", "expected s[0] != '-' [- != -]; Value out-of-range; s = -0"],
    ["i8", "", "expected s != nullptr [ != nullptr]; String does not contain valid number; s = "],
    ["i8", "5 ", invalid(" ", "5 ")],
    ["i64", " 0x10", invalid("x10", " 0x10")],
    ["u8", "+0x10", invalid("x10", "+0x10")],
    ["i32", "0x", invalid("x", "0x")],
    ["i32", "abc", invalid("abc", "abc")],
    ["i64", "9223372036854775807", 9223372036854775807n],
    ["i64", "9223372036854775808", erange("9223372036854775808")],
    ["u64", "18446744073709551616", erange("18446744073709551616")],
  ];
  for (const [field, quoted, expected] of cases) {
    test(`${field} ${JSON.stringify(quoted)}`, () => {
      expect(decodeField(field, quoted)).toEqual(expected);
    });
  }

  test("a value too wide for the field fails", () => {
    expect(decodeField("i8", "300")).toBe(
      "expected U(result) == value [44 == 300]; Value out-of-range for requested type.; value = 300",
    );
    expect(decodeField("u16", "65536")).toBe(
      "expected U(result) == value [0 == 65536]; Value out-of-range for requested type.; value = 65536",
    );
  });
});

describe("capnp convert json:binary quoted integers against C++ 1.6.1", () => {
  async function convert(json: string) {
    const out: number[] = [];
    const errs: string[] = [];
    const code = await runCli(["convert", "json:binary", cgrPath, "KitchenSink"], {
      stdin: new TextEncoder().encode(json),
      stdout: (chunk) => out.push(...chunk),
      stderr: (m) => errs.push(m),
    });
    const root = DynamicStruct.fromMessage(Message.fromFlat(Uint8Array.from(out)), sink);
    return { code, root, err: errs.join("\n") };
  }

  const report = (description: string, location: string) =>
    "*** ERROR CONVERTING PREVIOUS MESSAGE ***\n" +
    "The following error occurred while converting the message above.\n" +
    "This probably means the input data is invalid/corrupted.\n" +
    `Exception description: ${description}\n` +
    `Code location: ${location}\n` +
    "*** END ERROR ***";

  const recovered: [string, string, bigint, string, string][] = [
    [
      "i8",
      "300",
      44n,
      "expected U(result) == value [44 == 300]; Value out-of-range for requested type.; value = 300",
      "capnp/dynamic.c++:1739",
    ],
    ["i32", "abc", 0n, invalid("abc", "abc"), "kj/string.c++:43"],
    ["u64", "-0", 0n, "expected s[0] != '-' [- != -]; Value out-of-range; s = -0", "kj/string.c++:69"],
    ["i64", "9223372036854775808", 0n, erange("9223372036854775808"), "kj/string.c++:44"],
  ];
  for (const [field, quoted, value, description, location] of recovered) {
    test(`${field} ${JSON.stringify(quoted)} is written as ${value}, then reported`, async () => {
      const r = await convert(JSON.stringify({ [field]: quoted }));
      expect(r.code).toBe(1);
      expect(r.root.get(field).asBigInt()).toBe(value);
      expect(r.err).toBe(report(description, location));
    });
  }

  test("accepted strings convert without an error", async () => {
    const a = await convert('{"u64":" -1"}');
    expect([a.code, a.err, a.root.get("u64").asBigInt()]).toEqual([0, "", 18446744073709551615n]);
    const b = await convert('{"u16":"0x10"}');
    expect([b.code, b.err, b.root.get("u16").asBigInt()]).toEqual([0, "", 16n]);
  });
});
