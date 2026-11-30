import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CapnpError, DynamicStruct, SchemaLoader, decodeJson } from "../src/index.ts";
import { decodeBase64, decodeHex } from "../src/json.ts";

/**
 * Expected bytes are `kj::decodeBase64` / `kj::decodeHex` from capnproto 1.4.0
 * (libkj built from that tag). `json.c++` copies those bytes and ignores
 * `hadErrors`.
 */
function hex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

describe("decodeBase64", () => {
  test("matches kj::decodeBase64", () => {
    const cases: Array<[string, string]> = [
      ["Y29yZ2U", "636f726765"],
      ["Y29yZ2U===", "636f726765"],
      ["Y@29yZ2U=", "636f726765"],
      ["Y29yZ2U=", "636f726765"],
      ["Y29y Z2U=", "636f726765"],
    ];
    for (const [input, want] of cases) {
      expect(hex(decodeBase64(input))).toBe(want);
    }
  });
});

describe("decodeHex", () => {
  test("matches kj::decodeHex", () => {
    const cases: Array<[string, string]> = [
      ["1234abf21", "1234abf2"],
      ["1234axf2", "1234a0f2"],
      ["12 34", "1203"],
      ["1234ABF2", "1234abf2"],
      ["1234abf2", "1234abf2"],
    ];
    for (const [input, want] of cases) {
      expect(hex(decodeHex(input))).toBe(want);
    }
  });
});

describe("lenient decoder corpus", () => {

/**
 * Empty strings, odd lengths, padding, whitespace, bad nibbles, `+/` and
 * `-_`, non-ASCII, code points above 255, and U+DC00..U+DCFF raw bytes.
 * Each expected value is the lenient decoder on those raw bytes.
 */
  test("matches the raw-byte decoder on a fixed corpus", () => {
    const cases: Array<[string, string, string]> = [
      // empty
      ["", "", ""],
      // odd1
      ["a", "", ""],
      // odd3
      ["abc", "69b7", "ab"],
      // odd5
      ["abcde", "69b71d", "abcd"],
      // nopad
      ["YQ", "61", "00"],
      // onepad
      ["YQ=", "61", "00"],
      // twopad
      ["YQ==", "61", "0000"],
      // extrapad
      ["YQ====", "61", "000000"],
      // morepad
      ["YQ======", "61", "00000000"],
      // onlypad
      ["=", "", ""],
      // pads
      ["====", "", "0000"],
      // padmid
      ["YQ=YQ==", "610610", "000000"],
      // space
      ["YQ ==", "61", "0000"],
      // lf
      ["YQ\n==", "61", "0000"],
      // tab
      ["YQ\t==", "61", "0000"],
      // cr
      ["YQ\r==", "61", "0000"],
      // ff
      ["YQ\f==", "61", "0000"],
      // spaces
      ["  Y  Q  =  =  ", "61", "00000000000000"],
      // wsonly
      ["\t\n\r\f ", "", "0000"],
      // zz
      ["zz", "cf", "00"],
      // gg
      ["gg", "82", "00"],
      // spnib
      ["12 34", "d76df8", "1203"],
      // badx
      ["1234axf2", "d76df86b17f6", "1234a0f2"],
      // oddhex
      ["1234abf21", "d76df869b7f6", "1234abf2"],
      // g0
      ["0g", "d2", "00"],
      // 0g
      ["g0", "83", "00"],
      // junk
      ["****", "", "0000"],
      // plusslash
      ["+/", "fb", "00"],
      // dashunder
      ["-_", "", "00"],
      // plus2
      ["++//", "fbefff", "0000"],
      // dash3
      ["---___", "", "000000"],
      // mixedurl
      ["+-/_", "fb", "0000"],
      // yplus
      ["Y+Q/", "63e43f", "0000"],
      // ydash
      ["Y-Q_", "61", "0000"],
      // latin1
      ["\u00e9", "", "00"],
      // hexlatin
      ["12\u00e9", "d7", "1200"],
      // latinhex
      ["\u00e91", "", "00"],
      // latpair
      ["\u00e9\u00e9", "", "0000"],
      // cafe
      ["caf\u00e9", "71a7", "caf0"],
      // euro
      ["\u20ac", "", "00"],
      // greek
      ["\u03b1", "", "00"],
      // cjk
      ["\u4f60", "", "00"],
      // emoji
      ["\ud83d\ude00", "", "0000"],
      // smp
      ["\ud800\udc00", "", "0000"],
      // ascemoji
      ["A\ud83d\ude00B", "00", "a0000b"],
      // latasc
      ["\u00e9A\u00e9", "", "00a0"],
      // mix
      ["YQ==\u00e9-_", "61", "00000000"],
      // sentA
      ["\udc41", "", ""],
      // sent0
      ["\udc00", "", ""],
      // sentff
      ["\udcff", "", ""],
      // sentplus
      ["\udc2b", "", ""],
      // sentslash
      ["\udc2f", "", ""],
      // sentdash
      ["\udc2d", "", ""],
      // AsentB
      ["A\udc41B", "0000", "aa"],
      // high
      ["\ud800", "", "00"],
      // low
      ["\udd00", "", "00"],
      // lowend
      ["\udfff", "", "00"],
      // pair
      ["\ud800\udc41", "", "0000"],
      // pair0
      ["\ud800\udc00", "", "0000"],
      // AhighB
      ["A\ud800B", "00", "a000"],
    ];
    for (const [input, wantB64, wantHex] of cases) {
      expect(hex(decodeBase64(input))).toBe(wantB64);
      expect(hex(decodeHex(input))).toBe(wantHex);
    }
  });
});

// Release Cap'n Proto 1.4.0 exits 0 with empty data. A debug build throws.
describe("non-string JSON scalars", () => {
  const schema = SchemaLoader.fromCgr(
    new Uint8Array(readFileSync(join(import.meta.dir, "golden/dynamic-kitchen.cgr.bin"))),
  ).resolveStruct("JsonCustom");
  const data = (value: string, name: "b64Blob" | "hexBlob") =>
    DynamicStruct.fromMessage(decodeJson(`{"${name}":${value}}`, schema), schema).get(name).asData();
  test("matches capnp 1.4.0", () => {
    for (const value of [
      "null", "true", "false", "0", "1", "-1", "-0", "0.0", "1.5",
      "1e2", "1e21", "1e309", "1e-400", "9007199254740993",
    ]) {
      expect(data(value, "b64Blob")).toEqual(new Uint8Array());
      expect(data(value, "hexBlob")).toEqual(new Uint8Array());
    }
    for (const value of ["[]", "{}", "[1]", '{"a":1}']) {
      expect(() => data(value, "b64Blob")).toThrow(CapnpError);
      expect(() => data(value, "hexBlob")).toThrow(CapnpError);
    }
  });

  test("reads a \\u escape from the raw string bytes", () => {
    const got = DynamicStruct.fromMessage(
      decodeJson('{"hexBlob":"\\uDC41\\uDC42"}', schema),
      schema,
    )
      .get("hexBlob")
      .asData();
    expect(got).toEqual(new Uint8Array([0, 0, 0]));
  });
});
