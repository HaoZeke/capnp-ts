/**
 * Nesting limit for pointers inside struct list elements, against Cap'n Proto
 * C++ 1.6.1. `copyPointer` and `totalSize` copy an element's pointers with the
 * list's own limit; only `getStructElement` spends a level for the element.
 * Expected values were printed by struct-list-nesting-oracle.c++ linked
 * against capnp 1.6.1, with the same segment and nesting limit (64 for the
 * error text cases).
 */
import { describe, expect, test } from "bun:test";
import { Message, MessageBuilder, canonicalize, deepCopyPtr, isCanonical } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function result(f: () => string): string {
  try {
    return f();
  } catch (e) {
    return `error ${(e as Error).message}`;
  }
}

const CANON_DEPTH = "error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.";
const COPY_DEPTH =
  "error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";

/** Root struct, List(Struct) of 1 element, the element's pointer is a List(Bool) of 19 bits. */
const BIT_LIST =
  "0000000000000100010000000f000000040000000000010001000000990000000700000000000000";
/** Root struct, List(Struct) of 1 element, the element's pointer is a struct holding List(UInt8) [1, 2, 3]. */
const NESTED_STRUCT =
  "0000000000000100010000000f00000004000000000001000000000000000100010000001a0000000102030000000000";

/** Root struct, List(Struct) of 1 element whose pointer is null. */
const NULL_POINTER =
  "0000000000000100010000000f00000004000000000001000000000000000000";
const NULL_POINTER_CANONICAL = "000000000000010001000000070000000400000000000000";
const CYCLES =
  "error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";

const CASES: [string, number, string, string, string][] = [
  ["bit list", 1, BIT_LIST, CANON_DEPTH, COPY_DEPTH],
  ["bit list", 2, BIT_LIST, CANON_DEPTH, COPY_DEPTH],
  ["bit list", 3, BIT_LIST, BIT_LIST, "ok"],
  ["bit list", 4, BIT_LIST, BIT_LIST, "ok"],
  ["nested struct", 2, NESTED_STRUCT, CANON_DEPTH, COPY_DEPTH],
  ["nested struct", 3, NESTED_STRUCT, CANON_DEPTH, COPY_DEPTH],
  ["nested struct", 4, NESTED_STRUCT, NESTED_STRUCT, "ok"],
  ["nested struct", 5, NESTED_STRUCT, NESTED_STRUCT, "ok"],
  // totalSize skips a null element pointer, so the copy's getStructElement check fails first.
  ["null element pointer", 1, NULL_POINTER, CANON_DEPTH, COPY_DEPTH],
  ["null element pointer", 2, NULL_POINTER, CYCLES, "ok"],
  ["null element pointer", 3, NULL_POINTER, NULL_POINTER_CANONICAL, "ok"],
];

describe("nesting limit inside struct list elements against capnp 1.6.1", () => {
  test.each(CASES)("%s at limit %d", (_name, limit, seg, canon, copy) => {
    const msg = Message.fromSegments([bytes(seg)], { depthLimit: limit });
    expect(result(() => hex(canonicalize(msg, { depthLimit: limit })))).toBe(canon);
    expect(
      result(() => {
        const b = new MessageBuilder();
        deepCopyPtr(Message.fromSegments([bytes(seg)], { depthLimit: limit }).root(), b, b.rootSlot());
        return "ok";
      }),
    ).toBe(copy);
  });

  // ListReader::isCanonical reads elements through getStructElement, so it
  // needs 1 level more than canonicalize: C++ rejects the bit list up to
  // limit 3 and the nested struct up to limit 4.
  test.each([
    ["bit list", 3, BIT_LIST, "throws"],
    ["bit list", 4, BIT_LIST, true],
    ["nested struct", 4, NESTED_STRUCT, "throws"],
    ["nested struct", 5, NESTED_STRUCT, true],
    ["null element pointer", 2, NULL_POINTER, "throws"],
    ["null element pointer", 3, NULL_POINTER, false],
  ] as const)("isCanonical of %s at limit %d", (_name, limit, seg, verdict) => {
    const msg = Message.fromSegments([bytes(seg)], { depthLimit: limit });
    if (verdict === "throws") {
      expect(() => isCanonical(msg)).toThrow(CYCLES.slice("error ".length));
    } else {
      expect(isCanonical(msg)).toBe(verdict);
    }
  });
});

// Segments of the m14 and m21 messages in the malformed corpus.
const TAG_NOT_STRUCT =
  "0000000005000a00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000011000000170000000000000000000000000000000000000000000000000000000000000000000000010000000a00000000000000000000000000000000000000";
const CAP_IN_TEXT_SLOT =
  "0000000005000a00000000000000000000000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

describe("canonical error texts against capnp 1.6.1", () => {
  test("struct list whose tag is not a struct pointer", () => {
    const msg = Message.fromSegments([bytes(TAG_NOT_STRUCT)]);
    expect(result(() => hex(canonicalize(msg)))).toBe(
      "error expected elementTag->kind() == WirePointer::STRUCT [1 == 0]; Don't know how to handle non-STRUCT inline composite.",
    );
    expect(result(() => String(isCanonical(Message.fromSegments([bytes(TAG_NOT_STRUCT)]))))).toBe(
      "error expected tag->kind() == WirePointer::STRUCT [1 == 0]; INLINE_COMPOSITE lists of non-STRUCT type are not supported.",
    );
  });

  test("capability pointer", () => {
    const msg = Message.fromSegments([bytes(CAP_IN_TEXT_SLOT)]);
    expect(result(() => hex(canonicalize(msg)))).toBe(
      "error Cannot create a canonical message with a capability",
    );
    expect(isCanonical(Message.fromSegments([bytes(CAP_IN_TEXT_SLOT)]))).toBe(false);
  });
});

/**
 * Root struct with 7 pointers; pointer 6 is a List(Struct) of 1 element with
 * 1 data word (a = 5) and 1 pointer. C++ 1.6.1 `List<Struct>::Reader::operator[]`
 * past the limit reports at capnp/layout.c++:3165 and reads an empty struct.
 */
const ELEMENT_A5 =
  "00000000000007000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000017000000040000000100010005000000000000000000000000000000";

describe("struct list element at the nesting limit against capnp 1.6.1", () => {
  const read = (limit: number, recs?: string[]) => {
    const msg = Message.fromSegments([bytes(ELEMENT_A5)], { depthLimit: limit });
    if (recs) msg.onRecoverable = (e) => recs.push(`${e.location} ${e.description}`);
    return msg.root().getP(6, "list").listGetStruct(0).getU32(0);
  };

  test("recovering reads an empty struct and reports the limit", () => {
    const recs: string[] = [];
    expect(read(2, recs)).toBe(0);
    expect(recs).toEqual([`capnp/layout.c++:3165 ${CYCLES.slice("error ".length)}`]);
  });

  test("strict throws the limit", () => {
    expect(result(() => String(read(2)))).toBe(CYCLES);
  });

  test("one more level reads the element", () => {
    const recs: string[] = [];
    expect(read(3, recs)).toBe(5);
    expect(recs).toEqual([]);
  });
});
