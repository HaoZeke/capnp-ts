/**
 * `maxNestingDepth` takes `Infinity` for no limit, or a whole number from 0 to
 * `Number.MAX_SAFE_INTEGER`. Any other value throws `CapnpError("ARG")`
 * before anything is decoded, so `NaN` can not turn the cap off. The accepted
 * and rejected depths, and the error texts, at limits 0 to 3 and at the
 * default of 64 were printed by json-nesting-limit-oracle.c++ linked against
 * capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CapnpError, JsonCodec, SchemaLoader, decodeJson } from "../src/index.ts";

const ORACLE = [
  "0 obj0 ok",
  "0 arr0 ok",
  "0 obj1 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 arr1 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 obj2 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 arr2 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 obj3 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 arr3 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 obj4 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "0 arr4 error expected ++nestingDepth <= maxNestingDepth [1 <= 0]; JSON message nested too deeply.",
  "1 obj0 ok",
  "1 arr0 ok",
  "1 obj1 ok",
  "1 arr1 ok",
  "1 obj2 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "1 arr2 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "1 obj3 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "1 arr3 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "1 obj4 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "1 arr4 error expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
  "2 obj0 ok",
  "2 arr0 ok",
  "2 obj1 ok",
  "2 arr1 ok",
  "2 obj2 ok",
  "2 arr2 ok",
  "2 obj3 error expected ++nestingDepth <= maxNestingDepth [3 <= 2]; JSON message nested too deeply.",
  "2 arr3 error expected ++nestingDepth <= maxNestingDepth [3 <= 2]; JSON message nested too deeply.",
  "2 obj4 error expected ++nestingDepth <= maxNestingDepth [3 <= 2]; JSON message nested too deeply.",
  "2 arr4 error expected ++nestingDepth <= maxNestingDepth [3 <= 2]; JSON message nested too deeply.",
  "3 obj0 ok",
  "3 arr0 ok",
  "3 obj1 ok",
  "3 arr1 ok",
  "3 obj2 ok",
  "3 arr2 ok",
  "3 obj3 ok",
  "3 arr3 ok",
  "3 obj4 error expected ++nestingDepth <= maxNestingDepth [4 <= 3]; JSON message nested too deeply.",
  "3 arr4 error expected ++nestingDepth <= maxNestingDepth [4 <= 3]; JSON message nested too deeply.",
];
const DEFAULT_ORACLE = [
  "obj64 ok",
  "arr64 ok",
  "obj65 error expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.",
  "arr65 error expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.",
];

function failure(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    return `${(err as CapnpError).code} ${(err as CapnpError).message}`;
  }
  return "ok";
}

function nested(obj: boolean, depth: number): string {
  return (obj ? '{"a":' : "[").repeat(depth) + "1" + (obj ? "}" : "]").repeat(depth);
}

const BAD = [NaN, -Infinity, -1, 1.5, 2 ** 53];
const ARG = "ARG maxNestingDepth must be Infinity or a whole number, 0 or more";

describe("JSON maxNestingDepth", () => {
  function outcome(codec: JsonCodec, obj: boolean, depth: number): string {
    const result = failure(() => codec.decodeRaw(nested(obj, depth)));
    if (result === "ok") return `${obj ? "obj" : "arr"}${depth} ok`;
    expect(result.startsWith("DEPTH ")).toBe(true);
    return `${obj ? "obj" : "arr"}${depth} error ${result.slice("DEPTH ".length)}`;
  }

  test("each depth at limits 0 to 3 gives the C++ result and text", () => {
    const got: string[] = [];
    for (const limit of [0, 1, 2, 3]) {
      for (let depth = 0; depth <= 4; depth++) {
        for (const obj of [true, false]) {
          got.push(`${limit} ${outcome(new JsonCodec({ maxNestingDepth: limit }), obj, depth)}`);
        }
      }
    }
    expect(got).toEqual(ORACLE);
  });

  test("the default limit of 64 gives the C++ result and text", () => {
    const got: string[] = [];
    for (const depth of [64, 65]) {
      for (const obj of [true, false]) got.push(outcome(new JsonCodec(), obj, depth));
    }
    expect(got).toEqual(DEFAULT_ORACLE);
  });

  test("a value that is not Infinity or a whole number of 0 or more throws before decoding", () => {
    const schema = SchemaLoader.fromCgr(
      new Uint8Array(readFileSync(join(import.meta.dir, "golden", "dynamic-kitchen.cgr.bin"))),
    ).resolveStruct("KitchenSink");
    for (const maxNestingDepth of BAD) {
      expect(failure(() => new JsonCodec({ maxNestingDepth }))).toBe(ARG);
      expect(failure(() => decodeJson("not json", schema, { maxNestingDepth }))).toBe(ARG);
      const codec = new JsonCodec({ maxNestingDepth: 3 });
      expect(failure(() => codec.setMaxNestingDepth(maxNestingDepth))).toBe(ARG);
      expect(failure(() => codec.decodeRaw(nested(true, 4)))).toBe(
        "DEPTH expected ++nestingDepth <= maxNestingDepth [4 <= 3]; JSON message nested too deeply.",
      );
    }
  });

  test("a null option is the default limit of 64, and setMaxNestingDepth(null) throws", () => {
    const schema = SchemaLoader.fromCgr(
      new Uint8Array(readFileSync(join(import.meta.dir, "golden", "dynamic-kitchen.cgr.bin"))),
    ).resolveStruct("KitchenSink");
    const maxNestingDepth = null as unknown as number;
    const codec = new JsonCodec({ maxNestingDepth });
    const got: string[] = [];
    for (const depth of [64, 65]) {
      for (const obj of [true, false]) got.push(outcome(codec, obj, depth));
    }
    expect(got).toEqual(DEFAULT_ORACLE);
    expect(failure(() => decodeJson(nested(true, 65), schema, { maxNestingDepth }))).toBe(
      "DEPTH expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.",
    );
    expect(failure(() => codec.setMaxNestingDepth(maxNestingDepth))).toBe(ARG);
  });

  test("Infinity is no limit", () => {
    const codec = new JsonCodec({ maxNestingDepth: Infinity });
    expect(failure(() => codec.decodeRaw(nested(false, 200)))).toBe("ok");
    codec.setMaxNestingDepth(1);
    expect(failure(() => codec.decodeRaw(nested(false, 2)))).toBe(
      "DEPTH expected ++nestingDepth <= maxNestingDepth [2 <= 1]; JSON message nested too deeply.",
    );
    codec.setMaxNestingDepth(Infinity);
    expect(failure(() => codec.decodeRaw(nested(true, 200)))).toBe("ok");
  });

  test("setMaxNestingDepth(undefined) is accepted and removes the limit, as before", () => {
    const codec = new JsonCodec({ maxNestingDepth: 1 });
    codec.setMaxNestingDepth(undefined as unknown as number);
    expect(failure(() => codec.decodeRaw(nested(false, 200)))).toBe("ok");
  });
});
