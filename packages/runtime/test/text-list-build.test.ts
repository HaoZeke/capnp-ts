/**
 * List(Text) and List(Data) built at the arena level with `initPointerList`
 * and `writeText`, `writeTextBytes` and `writeData`.
 *
 * The expected frames and canonical bytes come from Cap'n Proto C++ 1.6.1 with
 * schema-evolution.capnp:
 *
 *   capnp encode schema-evolution.capnp LText < text | capnp convert binary:canonical
 *
 * where `text` is the value in the comment above each constant.
 */

import { describe, expect, test } from "bun:test";
import {
  Message,
  MessageBuilder,
  type BuilderOptions,
  canonicalize,
  writeData,
  writeText,
  writeTextBytes,
} from "../src/index.ts";

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

const LONG = "x".repeat(70);

/** `(v = ["ab", "", "\xc3\xbc", "x" * 70, "a\x00b", "tab\tq\""])`, from `capnp encode`. */
const TEXT_FRAME =
  "000000001600000000000000000001000100000036000000150000001a000000150000000a000000150000001a00" +
  "0000150000003a0200003500000022000000350000003a00000061620000000000000000000000000000c3bc0000" +
  "00000000787878787878787878787878787878787878787878787878787878787878787878787878787878787878" +
  "78787878787878787878787878787878787878787878787878787878000061006200000000007461620971220000";

/** The same message through `capnp convert binary:canonical`. */
const TEXT_CANONICAL = TEXT_FRAME.slice(16);

/** `(v = [0x"0100ff", "", "abc"])` as List(Data), through `capnp convert binary:canonical`. */
const DATA_CANONICAL =
  "0000000000000100010000001e000000090000001a0000000900000002000000050000001a0000000100ff00000000006162630000000000";

/** `(v = [])` as List(Text), through `capnp convert binary:canonical`. */
const EMPTY_CANONICAL = "00000000000001000100000006000000";

function buildText(opts?: BuilderOptions): Uint8Array {
  const b = new MessageBuilder(opts);
  const list = b.initRoot(0, 1).initPointerList(0, 6);
  writeText(list.add(0), "ab");
  writeText(list.add(1), "");
  writeText(list.add(2), "\u00fc");
  writeText(list.add(3), LONG);
  writeTextBytes(list.add(4), new Uint8Array([0x61, 0x00, 0x62]));
  writeText(list.add(5), 'tab\tq"');
  return b.toFlat();
}

describe("List(Text) and List(Data) built with the blob writers", () => {
  test("one segment gives the frame C++ 1.6.1 writes, and the same canonical bytes", () => {
    const flat = buildText();
    expect(hex(flat)).toBe(TEXT_FRAME);
    expect(hex(canonicalize(Message.fromFlat(flat)))).toBe(TEXT_CANONICAL);
    const list = Message.fromFlat(flat).root().getP(0);
    expect([0, 1, 2, 3, 5].map((i) => list.listGetText(i))).toEqual(["ab", "", "\u00fc", LONG, 'tab\tq"']);
  });

  test("many segments canonicalize to the C++ 1.6.1 bytes", () => {
    for (const firstWords of [1, 2, 3, 5, 8]) {
      const flat = buildText({ firstWords, fixedSegmentGrowth: true });
      const msg = Message.fromFlat(flat);
      expect(msg.segs.length).toBeGreaterThan(1);
      expect(hex(canonicalize(msg))).toBe(TEXT_CANONICAL);
    }
  });

  test("a rewritten element gives the bytes of the last value after canonicalization", () => {
    const b = new MessageBuilder();
    const list = b.initRoot(0, 1).initPointerList(0, 6);
    for (let i = 0; i < 6; i++) writeText(list.add(i), "placeholder text that is long");
    writeText(list.add(0), "ab");
    writeText(list.add(1), "");
    writeText(list.add(2), "\u00fc");
    writeText(list.add(3), LONG);
    writeTextBytes(list.add(4), new Uint8Array([0x61, 0x00, 0x62]));
    writeText(list.add(5), 'tab\tq"');
    expect(hex(canonicalize(Message.fromFlat(b.toFlat())))).toBe(TEXT_CANONICAL);
  });

  test("List(Data) and an empty List(Text) match C++ 1.6.1", () => {
    const b = new MessageBuilder();
    const list = b.initRoot(0, 1).initPointerList(0, 3);
    writeData(list.add(0), new Uint8Array([1, 0, 0xff]));
    writeData(list.add(1), new Uint8Array(0));
    writeData(list.add(2), new TextEncoder().encode("abc"));
    const msg = Message.fromFlat(b.toFlat());
    expect(hex(canonicalize(msg))).toBe(DATA_CANONICAL);

    const e = new MessageBuilder();
    e.initRoot(0, 1).initPointerList(0, 0);
    expect(hex(canonicalize(Message.fromFlat(e.toFlat())))).toBe(EMPTY_CANONICAL);
  });

  test("a struct pointer field takes the same writers as setText and setData", () => {
    const a = new MessageBuilder();
    const ra = a.initRoot(1, 3);
    ra.setText(0, "\u00fc");
    ra.setTextBytes(1, new Uint8Array([0xff]));
    ra.setData(2, new Uint8Array([7]));
    const b = new MessageBuilder();
    const rb = b.initRoot(1, 3);
    writeText(rb.slot(0), "\u00fc");
    writeTextBytes(rb.slot(1), new Uint8Array([0xff]));
    writeData(rb.slot(2), new Uint8Array([7]));
    expect(hex(b.toFlat())).toBe(hex(a.toFlat()));
  });
});
