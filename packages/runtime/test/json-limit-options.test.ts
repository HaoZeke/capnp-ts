/**
 * `maxNestingDepth` takes `Infinity` for no limit, or a whole number from 0 to
 * `Number.MAX_SAFE_INTEGER`. Any other value throws `CapnpError("ARG")`
 * before anything is decoded, so `NaN` can not turn the cap off. The accepted
 * and rejected depths at limits 0 to 3 were printed by
 * json-nesting-limit-oracle.c++ linked against capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CapnpError, JsonCodec, SchemaLoader, decodeJson } from "../src/index.ts";

const ORACLE = [
  "0 obj0 ok",
  "0 arr0 ok",
  "0 obj1 error",
  "0 arr1 error",
  "0 obj2 error",
  "0 arr2 error",
  "0 obj3 error",
  "0 arr3 error",
  "0 obj4 error",
  "0 arr4 error",
  "1 obj0 ok",
  "1 arr0 ok",
  "1 obj1 ok",
  "1 arr1 ok",
  "1 obj2 error",
  "1 arr2 error",
  "1 obj3 error",
  "1 arr3 error",
  "1 obj4 error",
  "1 arr4 error",
  "2 obj0 ok",
  "2 arr0 ok",
  "2 obj1 ok",
  "2 arr1 ok",
  "2 obj2 ok",
  "2 arr2 ok",
  "2 obj3 error",
  "2 arr3 error",
  "2 obj4 error",
  "2 arr4 error",
  "3 obj0 ok",
  "3 arr0 ok",
  "3 obj1 ok",
  "3 arr1 ok",
  "3 obj2 ok",
  "3 arr2 ok",
  "3 obj3 ok",
  "3 arr3 ok",
  "3 obj4 error",
  "3 arr4 error",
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
  test("each depth at limits 0 to 3 is accepted or rejected as in C++", () => {
    const got: string[] = [];
    for (const limit of [0, 1, 2, 3]) {
      for (let depth = 0; depth <= 4; depth++) {
        for (const obj of [true, false]) {
          const codec = new JsonCodec({ maxNestingDepth: limit });
          const result = failure(() => codec.decodeRaw(nested(obj, depth)));
          got.push(`${limit} ${obj ? "obj" : "arr"}${depth} ${result === "ok" ? "ok" : "error"}`);
          if (result !== "ok") expect(result).toBe("DEPTH JSON message nested too deeply");
        }
      }
    }
    expect(got).toEqual(ORACLE);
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
      expect(failure(() => codec.decodeRaw(nested(true, 4)))).toBe("DEPTH JSON message nested too deeply");
    }
  });

  test("Infinity is no limit", () => {
    const codec = new JsonCodec({ maxNestingDepth: Infinity });
    expect(failure(() => codec.decodeRaw(nested(false, 200)))).toBe("ok");
    codec.setMaxNestingDepth(1);
    expect(failure(() => codec.decodeRaw(nested(false, 2)))).toBe("DEPTH JSON message nested too deeply");
    codec.setMaxNestingDepth(Infinity);
    expect(failure(() => codec.decodeRaw(nested(true, 200)))).toBe("ok");
  });
});
