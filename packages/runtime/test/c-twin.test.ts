/**
 * MessageBuilder against the answers of c-capnproto in interop/golden/c_twin.txt.
 *
 * interop/run_c_twin.sh makes the same comparison with the library itself and
 * checks that the file is current. It adds random messages, and there each side
 * also reads the bytes of the other.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  Twin,
  fromHex,
  namedCases,
  parseGolden,
  readFrame,
} from "../../../interop/c_twin_cases.ts";
import { ElemSize, Message } from "../src/index.ts";

const golden = parseGolden(
  readFileSync(new URL("../../../interop/golden/c_twin.txt", import.meta.url), "utf8"),
);

test("the file has one answer for every named message", () => {
  expect([...golden.keys()]).toEqual(Object.keys(namedCases));
});

for (const [name, build] of Object.entries(namedCases)) {
  describe(name, () => {
    test("has the bytes of c-capnproto in one segment", () => {
      const twin = new Twin();
      build(twin);
      expect(twin.builder.segmentCount).toBe(1);
      expect(twin.forms()).toEqual(golden.get(name)!);
    });

    test.each([1, 2, 3, 4, 8])("keeps its content in segments of %d words", (words) => {
      const twin = new Twin(words);
      build(twin);
      const { framed, canonical } = twin.forms();
      expect(readFrame(framed)).toBe(readFrame(golden.get(name)!.framed));
      expect(canonical).toBe(golden.get(name)!.canonical);
    });
  });
}

test("a list of one-word structs reads the same in both encodings of c-capnproto", () => {
  const read = (name: string) => {
    const list = Message.fromFlat(fromHex(golden.get(name)!.framed)).root().getP(0);
    const values = Array.from({ length: list.count }, (_, i) => list.listGetStruct(i).getU64(0));
    return { size: list.esize, values };
  };
  const values = [100n, 200n, 300n];
  expect(read("one-word-structs")).toEqual({ size: ElemSize.Composite, values });
  expect(read("one-word-structs-by-size")).toEqual({ size: ElemSize.EightBytes, values });
});
