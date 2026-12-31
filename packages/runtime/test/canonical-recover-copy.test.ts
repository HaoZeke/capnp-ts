/**
 * Recovering canonicalize where capnp 1.6.1 records an error and still copies:
 * a root it cannot read, struct list elements past the nesting limit, and the
 * faults that only the copy meets. Expected lines were printed by
 * message-size-oracle.c++ (step `canonhex`, REC=1) linked against capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { Message, canonicalize } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function hexOf(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function run(mode: "seg" | "flat", hex: string, traversalWords: number, depthLimit: number, steps: number): string[] {
  const records: string[] = [];
  const onRecoverable = (e: { description: string; location: string }) =>
    void records.push(`${e.description} @ ${e.location}`);
  const msg =
    mode === "seg"
      ? Message.fromSegments([bytes(hex)], { traversalWords, depthLimit })
      : Message.fromFlat(bytes(hex), { traversalWords, depthLimit, onRecoverable });
  msg.onRecoverable = onRecoverable;
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    let res: string;
    try {
      res = hexOf(canonicalize(msg));
    } catch (e) {
      res = `error ${(e as Error).message}`;
    }
    out.push(`canonhex ${res} [left ${msg.remainingTraversal()}] {${records.splice(0).join(" | ")}}`);
  }
  return out;
}

const TRAVERSAL = "Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153";
const NO_ROOT =
  "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99";
const ROOT_OOB = "expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds.";
const NESTED = "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. @ capnp/layout.c++:786";
const CYCLES = "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";
const ELEMENT = `${CYCLES} @ capnp/layout.c++:3165`;
const CAP = "Cannot create a canonical message with a capability @ capnp/layout.c++:2086";
const NO_CAP = "Message contained invalid capability pointer. @ capnp/layout.c++:2097";
const NOT_CANONICAL = "error expected builder.isCanonical()";
const EMPTY = "fcffffff00000000";

// Root struct of 1 data word and 1 pointer to a 3 byte list.
const SMALL = "00000000010001008877665544332211010000001a0000000102030000000000";

describe("canonicalize of a root it cannot read with onRecoverable like capnp 1.6.1", () => {
  const cases: [string, "seg" | "flat", string, number, number, string[]][] = [
    [
      "a budget of 0 copies the empty struct, twice",
      "seg",
      SMALL,
      0,
      64,
      [`canonhex ${EMPTY} [left 0] {${TRAVERSAL} | ${NO_ROOT}}`, `canonhex ${EMPTY} [left 0] {${TRAVERSAL} | ${NO_ROOT}}`],
    ],
    [
      "a budget of 1 throws, then copies the empty struct",
      "seg",
      SMALL,
      1,
      64,
      [`canonhex error ${ROOT_OOB} [left 0] {${TRAVERSAL}}`, `canonhex ${EMPTY} [left 0] {${TRAVERSAL} | ${NO_ROOT}}`],
    ],
    ["an empty first segment", "flat", "0000000000000000", 100, 64, [`canonhex ${EMPTY} [left 100] {${NO_ROOT}}`]],
    [
      "a frame that ends in the first segment",
      "flat",
      "0000000005000000",
      100,
      64,
      [
        `canonhex ${EMPTY} [left 100] {expected array.size() - offset >= segmentSize [0 >= 5]; Message ends prematurely in first segment. @ capnp/serialize.c++:58 | ${NO_ROOT}}`,
      ],
    ],
  ];

  test.each(cases)("%s", (_name, mode, hex, traversalWords, depthLimit, expected) => {
    expect(run(mode, hex, traversalWords, depthLimit, expected.length)).toEqual(expected);
  });
});

describe("canonicalize of struct list elements past the nesting limit with onRecoverable like capnp 1.6.1", () => {
  const LIST_OF_EMPTY = "000000000000010001000000070000000400000000000000";
  const cases: [string, string, number, number, string][] = [
    [
      "an element with only data",
      "0000000000000100010000000f00000004000000010000000700000000000000",
      5,
      2,
      `canonhex ${LIST_OF_EMPTY} [left 1] {${ELEMENT}}`,
    ],
    [
      "an element with a text pointer",
      "0000000000000100010000000f0000000400000000000100010000001a0000006869000000000000",
      5,
      2,
      `canonhex ${LIST_OF_EMPTY} [left 1] {${NESTED} | ${ELEMENT}}`,
    ],
    [
      "5 zero-size elements",
      "0000000001000100887766554433221101000000070000001400000000000000",
      8,
      2,
      `canonhex 0000000001000100887766554433221101000000070000001400000000000000 [left 0] {${Array(5).fill(ELEMENT).join(" | ")}}`,
    ],
  ];

  test.each(cases)("%s", (_name, hex, traversalWords, depthLimit, expected) => {
    expect(run("seg", hex, traversalWords, depthLimit, 1)).toEqual([expected]);
  });

  test("the elements of a strict canonicalize still throw", () => {
    const msg = Message.fromSegments([bytes("0000000000000100010000000f00000004000000010000000700000000000000")], {
      depthLimit: 2,
    });
    expect(() => canonicalize(msg)).toThrow(CYCLES);
  });
});

describe("faults only the copy of a recovering canonicalize meets, like capnp 1.6.1", () => {
  const cases: [string, string, number, number, string][] = [
    [
      "a capability with no cap table",
      "000000000100010011000000000000000300000000000000",
      1000,
      64,
      `canonhex ${NOT_CANONICAL} [left 998] {${CAP} | ${NO_CAP}}`,
    ],
    [
      "2 capabilities at the nesting limit",
      "0000000001000200090000000000000003000000000000000300000001000000",
      5,
      1,
      `canonhex ${NOT_CANONICAL} [left 3] {${NESTED} | ${NESTED} | ${CAP} | ${NO_CAP} | ${CAP} | ${NO_CAP}}`,
    ],
    [
      "an unknown pointer at the nesting limit",
      "00000000000001000700000000000000",
      3,
      1,
      `canonhex ${NOT_CANONICAL} [left 1] {${NESTED} | expected src->isCapability(); Unknown pointer type. @ capnp/layout.c++:2081}`,
    ],
    [
      "a List(Void) the copy cannot pay for",
      "00000000000001000100000018000000",
      3,
      2,
      `canonhex ${NOT_CANONICAL} [left 1] {${TRAVERSAL} | expected amplifiedRead(srcSegment, elementCount * (ONE * WORDS / ELEMENTS)); Message contains amplified list pointer. @ capnp/layout.c++:2062}`,
    ],
  ];

  test.each(cases)("%s", (_name, hex, traversalWords, depthLimit, expected) => {
    expect(run("seg", hex, traversalWords, depthLimit, 1)).toEqual([expected]);
  });
});
