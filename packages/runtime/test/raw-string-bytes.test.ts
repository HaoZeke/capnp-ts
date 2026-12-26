/**
 * `rawStringToBytes` writes a lone U+DC00..U+DCFF back as its raw byte.
 * Any other unpaired surrogate is written as U+FFFD and does not throw.
 * A code unit at or above U+E000 is written as itself.
 */
import { describe, expect, test } from "bun:test";
import { rawStringByteLength, rawStringToBytes } from "../src/utf8.ts";

const REPLACEMENT = [0xef, 0xbf, 0xbd];

describe("raw string bytes", () => {
  test("an unpaired surrogate that is not a sentinel is U+FFFD", () => {
    const cases: [string, number[]][] = [
      ["a\ud800b", [0x61, ...REPLACEMENT, 0x62]],
      ["\udbff", REPLACEMENT],
      ["\udd00", REPLACEMENT],
      ["\udfff", REPLACEMENT],
      ["\ud800\ud800", [...REPLACEMENT, ...REPLACEMENT]],
    ];
    for (const [text, bytes] of cases) {
      expect([...rawStringToBytes(text)]).toEqual(bytes);
      expect(rawStringByteLength(text)).toBe(bytes.length);
    }
  });

  test("a sentinel is its byte, and a pair is 4 bytes", () => {
    const cases: [string, number[]][] = [
      ["x\udc41y", [0x78, 0x41, 0x79]],
      ["\udcff", [0xff]],
      ["\ud83d\ude00", [0xf0, 0x9f, 0x98, 0x80]],
      ["\ud800\udc41", [0xf0, 0x90, 0x81, 0x81]],
    ];
    for (const [text, bytes] of cases) {
      expect([...rawStringToBytes(text)]).toEqual(bytes);
      expect(rawStringByteLength(text)).toBe(bytes.length);
    }
  });

  test("a code unit at or above U+E000 is itself", () => {
    const cases: [string, number[]][] = [
      ["\ue000", [0xee, 0x80, 0x80]],
      ["A\ue000", [0x41, 0xee, 0x80, 0x80]],
      ["\ue000\ue000", [0xee, 0x80, 0x80, 0xee, 0x80, 0x80]],
      ["\uffff", [0xef, 0xbf, 0xbf]],
      ["A\uffffB", [0x41, 0xef, 0xbf, 0xbf, 0x42]],
    ];
    for (const [text, bytes] of cases) {
      expect([...rawStringToBytes(text)]).toEqual(bytes);
      expect(rawStringByteLength(text)).toBe(bytes.length);
    }
  });

  test("a string with no surrogate is encoded in 1 call", () => {
    const encode = TextEncoder.prototype.encode;
    const calls: string[] = [];
    TextEncoder.prototype.encode = function (input?: string) {
      calls.push(input ?? "");
      return encode.call(this, input);
    };
    try {
      for (const text of ["A\ue000", "\ue000\ue000", "a\uff01b\uff1f", "\ufeffx"]) {
        calls.length = 0;
        rawStringToBytes(text);
        expect(calls).toEqual([text]);
      }
    } finally {
      TextEncoder.prototype.encode = encode;
    }
  });
});
