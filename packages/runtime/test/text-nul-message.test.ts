/**
 * Text that does not end in a NUL gives the `readTextPointer` error of
 * Cap'n Proto C++ 1.6.1 from every reader.
 *
 * The frames and messages are rows LData>LText, LListU8>LText, DataNoNul>Text
 * and DataEmpty>Text of golden/schema-evolution-161.txt, written and read by
 * schema-evolution-oracle.c++ against Cap'n Proto C++ 1.6.1.
 */

import { describe, expect, test } from "bun:test";
import { CapnpError, DynamicList, ListSchema, Message, Type } from "../src/index.ts";

function frame(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
}

const DETAIL = "Message contains text that is not NUL-terminated.";
const lastByte = (c: string) => `expected cptr[unboundedSize] == '\\0' [${c} == \u0000]; ${DETAIL}`;

/** List(Data) [0x"0100ff", 0x""] read as List(Text). */
const DATA_LIST = frame(
  "000000000500000000000000000001000100000016000000050000001a00000005000000020000000100ff0000000000",
);

/** List(List(UInt8)) [[1, 2], [3]] read as List(Text). */
const BYTES_LISTS = frame(
  "0000000006000000000000000000010001000000160000000500000012000000050000000a00000001020000000000000300000000000000",
);

/** { v :Data } with v = "hi" and with v empty, read as { v :Text }. */
const DATA_HI = frame("0000000003000000000000000000010001000000120000006869000000000000");
const DATA_EMPTY = frame("000000000200000000000000000001000100000002000000");

function messageOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    expect((e as CapnpError).code).toBe("TEXT");
    return (e as CapnpError).message;
  }
  throw new Error("expected a TEXT error");
}

describe("Text without a NUL", () => {
  test("a List(Text) element names the last byte, from listGetText and the dynamic API", () => {
    for (const [flat, last] of [
      [DATA_LIST, "\u00ff"],
      [BYTES_LISTS, "\u0002"],
    ] as const) {
      const list = Message.fromFlat(flat).root().getP(0);
      const dyn = new DynamicList.Reader(ListSchema.of(Type.TEXT), list);
      expect(messageOf(() => list.listGetText(0))).toBe(lastByte(last));
      expect(messageOf(() => dyn.get(0).asText())).toBe(lastByte(last));
    }
  });

  test("a Text field names the last byte, and an empty one fails the size check", () => {
    const root = Message.fromFlat(DATA_HI).root();
    expect(messageOf(() => root.getText(0))).toBe(lastByte("i"));
    const empty = Message.fromFlat(DATA_EMPTY).root();
    expect(messageOf(() => empty.getText(0))).toBe(`expected size > ZERO * BYTES [0 > 0]; ${DETAIL}`);
    const list = Message.fromFlat(DATA_LIST).root().getP(0);
    const dyn = new DynamicList.Reader(ListSchema.of(Type.TEXT), list);
    expect(messageOf(() => list.listGetText(1))).toBe(`expected size > ZERO * BYTES [0 > 0]; ${DETAIL}`);
    expect(messageOf(() => dyn.get(1).asText())).toBe(`expected size > ZERO * BYTES [0 > 0]; ${DETAIL}`);
  });
});
