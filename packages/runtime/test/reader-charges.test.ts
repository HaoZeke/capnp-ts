/**
 * Reads charge the traversal budget and check the nesting limit in the order
 * Cap'n Proto C++ 1.6.1 does. Expected values were printed by
 * message-size-oracle.c++ linked against capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { Message, canonicalize } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function outcome(msg: Message, read: () => unknown): string {
  try {
    read();
    return `ok [left ${msg.remainingTraversal()}]`;
  } catch (e) {
    return `error ${(e as Error).message} [left ${msg.remainingTraversal()}]`;
  }
}

// Root struct of 1 data word and 1 pointer to a 3 byte list.
const SMALL = "00000000010001008877665544332211010000001a0000000102030000000000";
// Root struct whose pointer is a 1 word composite list with a tag of 1 element of 2 data words.
const OVERRUN = "0000000000000100010000000f00000008000000010000000500000000000000";
// Root struct whose pointer is a 1 word composite list with a byte list pointer as its tag.
const TAG_NOT_STRUCT = "0000000000000100010000000f00000005000000020000000500000000000000";
// A capability pointer as the root.
const CAP_ROOT = "0300000000000000";
// Root struct of 1 data word and 2 capability pointers.
const CAP_FIELDS = "0000000001000200090000000000000003000000000000000300000001000000";
// A 3 byte list as the root.
const LIST_ROOT = "010000001a0000006869000000000000";
const NESTING =
  "error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";
const TRAVERSAL = "error Exceeded message traversal limit.  See capnp::ReaderOptions.";

describe("root pointer charge", () => {
  test("the root pointer and the root struct are charged 1 word each", () => {
    const msg = Message.fromSegments([bytes(SMALL)], { traversalWords: 5 });
    expect(outcome(msg, () => msg.root())).toBe("ok [left 1]");
    expect(outcome(msg, () => msg.root())).toBe(`${TRAVERSAL} [left 0]`);
  });
});

describe("canonicalize charges a struct list before checking its tag", () => {
  const run = (seg: string, traversalWords: number) => {
    const msg = Message.fromSegments([bytes(seg)], { traversalWords });
    return outcome(msg, () => canonicalize(msg));
  };

  test("an overrun is reported after the list is charged", () => {
    expect(run(OVERRUN, 5)).toBe(
      "error expected actualSize <= wordCount [2 <= 1]; Struct list pointer's elements overran size. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. [left 0]",
    );
  });

  test("a budget too small for the list is a traversal error, not an overrun", () => {
    expect(run(OVERRUN, 4)).toBe(`${TRAVERSAL} [left 1]`);
  });

  test("a tag that is not a struct is reported after the list is charged", () => {
    expect(run(TAG_NOT_STRUCT, 5)).toBe(
      "error expected elementTag->kind() == WirePointer::STRUCT [1 == 0]; Don't know how to handle non-STRUCT inline composite. [left 0]",
    );
  });
});

describe("a capability read as a struct or a list checks the nesting limit first", () => {
  test("a capability root read as a struct at nesting limit 0", () => {
    const msg = Message.fromSegments([bytes(CAP_ROOT)], { traversalWords: 10, depthLimit: 0 });
    expect(outcome(msg, () => msg.root("struct"))).toBe(`${NESTING} [left 8]`);
  });

  test("a capability field read as a struct at nesting limit 1", () => {
    const msg = Message.fromSegments([bytes(CAP_FIELDS)], { traversalWords: 20, depthLimit: 1 });
    const root = msg.root("struct");
    expect(outcome(msg, () => root.getP(0, "struct"))).toBe(`${NESTING} [left 15]`);
  });

  test("a capability field read as a list at nesting limit 1", () => {
    const msg = Message.fromSegments([bytes(CAP_FIELDS)], { traversalWords: 20, depthLimit: 1 });
    const root = msg.root("struct");
    expect(outcome(msg, () => root.getP(1, "list"))).toBe(`${NESTING} [left 15]`);
  });

  test("below the limit the kind is checked", () => {
    const msg = Message.fromSegments([bytes(CAP_FIELDS)], { traversalWords: 20, depthLimit: 2 });
    const root = msg.root("struct");
    expect(outcome(msg, () => root.getP(0, "struct"))).toBe(
      "error expected ref->kind() == WirePointer::STRUCT [3 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected. [left 15]",
    );
  });
});

describe("canonicalize reads the root as a struct", () => {
  test("a message without a root pointer", () => {
    // Stream framing for 1 segment of 0 words.
    const msg = Message.fromFlat(new Uint8Array(8), { traversalWords: 10 });
    expect(outcome(msg, () => canonicalize(msg))).toBe(
      "error expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. [left 10]",
    );
  });

  test("a list root is rejected before the list is charged", () => {
    const msg = Message.fromSegments([bytes(LIST_ROOT)], { traversalWords: 2 });
    expect(outcome(msg, () => canonicalize(msg))).toBe(
      "error expected ref->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected. [left 0]",
    );
  });

  test("a capability root", () => {
    const msg = Message.fromSegments([bytes(CAP_ROOT)], { traversalWords: 10 });
    expect(outcome(msg, () => canonicalize(msg))).toBe(
      "error expected ref->kind() == WirePointer::STRUCT [3 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected. [left 8]",
    );
  });

  test("a capability root past the nesting limit", () => {
    const msg = Message.fromSegments([bytes(CAP_ROOT)], { traversalWords: 10, depthLimit: 0 });
    expect(outcome(msg, () => canonicalize(msg))).toBe(`${NESTING} [left 8]`);
  });
});

// A capability pointer, or struct list elements past the nesting limit, fail
// only the copy of C++ canonicalize. It first runs totalSize over the whole
// message, which can fail on a later pointer, gives back the counted words,
// and then charges the copy reads one at a time up to the failing one.
// Root struct of a capability pointer and a struct pointer past the segment.
const CAP_THEN_OOB = "00000000000002000300000000000000d007000001000000";
// Root struct of a capability pointer and a pointer of the reserved kind.
const CAP_THEN_UNKNOWN = "000000000000020003000000000000000700010000000000";
// Root struct of a capability pointer and a chain of 4 structs.
const CAP_THEN_DEEP = "0000000000000200030000000000000000000000000001000000000000000100000000000000010000000000010000000700000000000000";
// Root struct of a capability pointer and a 1000 element List(Void).
const CAP_THEN_VOID = "0000000000000200030000000000000001000000401f0000";
// Root struct of a 1000 element List(Void) and a capability pointer.
const VOID_THEN_CAP = "000000000000020005000000401f00000300000000000000";
// Root struct of a 16 byte list and a capability pointer.
const BYTES_THEN_CAP = "00000000000002000500000082000000030000000000000001000000000000000200000000000000";
// Root struct of 1 data word and a struct list of 5 elements of 0 words.
const ZERO_SIZE_STRUCT_LIST = "0000000001000100887766554433221101000000070000001400000000000000";

const COPY_ERROR_CASES: [string, string, number, number, string[]][] = [
  ["CAP_THEN_OOB", CAP_THEN_OOB, 64, 64, ["canon error expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. [left 60]","root 0 [left 56]"]],
  ["CAP_THEN_UNKNOWN", CAP_THEN_UNKNOWN, 64, 64, ["canon error Unknown pointer type. [left 60]","root 0 [left 56]"]],
  ["CAP_THEN_DEEP", CAP_THEN_DEEP, 64, 3, ["canon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. [left 58]","root 0 [left 54]"]],
  ["CAP_THEN_VOID", CAP_THEN_VOID, 64, 64, ["canon error Cannot create a canonical message with a capability [left 62]","root 0 [left 58]"]],
  ["CAP_THEN_VOID", CAP_THEN_VOID, 5, 64, ["canon error Cannot create a canonical message with a capability [left 3]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 1]"]],
  ["VOID_THEN_CAP", VOID_THEN_CAP, 64, 64, ["canon error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 62]","root 0 [left 58]"]],
  ["VOID_THEN_CAP", VOID_THEN_CAP, 900, 64, ["canon error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 898]","root 0 [left 894]"]],
  ["VOID_THEN_CAP", VOID_THEN_CAP, 1100, 64, ["canon error Cannot create a canonical message with a capability [left 98]","root 0 [left 94]"]],
  ["BYTES_THEN_CAP", BYTES_THEN_CAP, 8, 64, ["canon error Cannot create a canonical message with a capability [left 4]","root 0 [left 0]"]],
  ["BYTES_THEN_CAP", BYTES_THEN_CAP, 64, 64, ["canon error Cannot create a canonical message with a capability [left 60]","root 0 [left 56]"]],
  ["ZERO_SIZE_STRUCT_LIST", ZERO_SIZE_STRUCT_LIST, 64, 2, ["canon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions. [left 56]","root 1 [left 52]"]],
  ["ZERO_SIZE_STRUCT_LIST", ZERO_SIZE_STRUCT_LIST, 6, 2, ["canon error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 3]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 1]"]],
];

describe("canonicalize after an error that only the copy raises", () => {
  for (const [name, seg, traversalWords, depthLimit, expected] of COPY_ERROR_CASES) {
    test(`${name} with ${traversalWords} words and nesting limit ${depthLimit}`, () => {
      const msg = Message.fromSegments([bytes(seg)], { traversalWords, depthLimit });
      const got = [
        `canon ${outcome(msg, () => canonicalize(msg))}`,
        `root ${outcome(msg, () => msg.root("struct"))}`,
      ];
      expect(got).toEqual(expected.map((line) => line.replace(/^(canon|root) (\d+) /, "$1 ok ")));
    });
  }
});
