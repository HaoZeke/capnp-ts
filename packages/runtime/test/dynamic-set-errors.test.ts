/** The errors of a dynamic set keep their codes and messages, including the values they name. */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CapnpError, MessageBuilder, SchemaLoader, initDynamicRoot } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));

function errorOf(f: () => unknown): { code: string; message: string } | null {
  try {
    f();
    return null;
  } catch (e) {
    if (!(e instanceof CapnpError)) throw e;
    return { code: String(e.code), message: e.message };
  }
}

test("list index and integer range errors name the value", () => {
  const loader = SchemaLoader.fromCgr(
    new Uint8Array(readFileSync(join(here, "golden", "dynamic-kitchen.cgr.bin"))),
  );
  const root = initDynamicRoot(new MessageBuilder(), loader.resolveStruct("KitchenSink"));
  const row = root.init("matrix", 1).asList().init(0, 3).asList();
  row.set(2, -7);
  expect(row.get(2).asInt32()).toBe(-7);

  expect(errorOf(() => row.set(3, 1))).toEqual({ code: "BOUNDS", message: "list index 3 out of bounds (size 3)" });
  expect(errorOf(() => row.set(-1, 1))).toEqual({ code: "BOUNDS", message: "list index -1 out of bounds (size 3)" });
  expect(errorOf(() => row.set(1.5, 1))).toEqual({ code: "BOUNDS", message: "list index 1.5 out of bounds (size 3)" });
  expect(errorOf(() => row.get(3))).toEqual({ code: "BOUNDS", message: "list index 3 out of bounds (size 3)" });
  expect(errorOf(() => row.set(0, 2 ** 31))).toEqual({
    code: "ARG",
    message: "value 2147483648 out of range for Int32",
  });
  expect(errorOf(() => root.set("u8", 256))).toEqual({ code: "ARG", message: "value 256 out of range for UInt8" });
  expect(errorOf(() => root.set("u64", -1n))).toEqual({ code: "ARG", message: "value -1 out of range for UInt64" });
});
