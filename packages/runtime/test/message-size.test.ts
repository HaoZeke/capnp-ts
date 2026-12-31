/**
 * `totalSize` and `targetSize` match Cap'n Proto C++ 1.6.1
 * `AnyStruct::Reader::totalSize()`, `AnyList::Reader::totalSize()` and
 * `AnyPointer::Reader::targetSize()`: the words and capabilities counted, the
 * error raised, and the traversal budget left after each read. Expected values
 * were printed by message-size-oracle.c++ linked against capnp 1.6.1; each
 * step reads the root again, as the oracle does.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Message,
  MessageBuilder,
  SchemaLoader,
  type MessageSize,
  initDynamicRoot,
  readDynamicRoot,
  targetSize,
  totalSize,
} from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const size = (s: MessageSize) => `${s.wordCount} ${s.capCount}`;

function step(msg: Message, name: string): string {
  const [kind, arg] = name.split(":");
  const i = Number(arg);
  switch (kind) {
    case "root":
      return `${msg.root("struct").dwords}`;
    case "total":
      return size(totalSize(msg.root("struct")));
    case "target":
      return size(targetSize(msg));
    case "ptarget":
      return size(targetSize(msg.root("struct"), i));
    case "stotal":
      return size(totalSize(msg.root("struct").getP(i, "struct")));
    case "ltotal":
      return size(totalSize(msg.root("struct").getP(i, "list")));
  }
  throw new Error(`unknown step ${name}`);
}

function run(mode: "seg" | "flat", hex: string, traversalWords: number, depthLimit: number, steps: string[]): string[] {
  const opts = { traversalWords, depthLimit };
  const msg = mode === "flat" ? Message.fromFlat(bytes(hex), opts) : Message.fromSegments([bytes(hex)], opts);
  return steps.map((name) => {
    let out: string;
    try {
      out = `${name} ${step(msg, name)}`;
    } catch (e) {
      out = `${name} error ${(e as Error).message}`;
    }
    return `${out} [left ${msg.remainingTraversal()}]`;
  });
}

// Root struct of 1 data word and 1 pointer to a 3 byte list.
const SMALL = "00000000010001008877665544332211010000001a0000000102030000000000";
// A chain of 3 structs of 1 pointer below the root, ending in a struct of 1 data word.
const STRUCT_CHAIN = "00000000000001000000000000000100000000000000010000000000010000004200000000000000";
// Root struct whose pointer is a 65 element bit list.
const BIT_LIST = "00000000000001000100000009020000ffffffffffffffff0100000000000000";
// Root struct whose pointer is a struct list of 2 elements of 1 data word with 6 words claimed.
const PADDED_STRUCT_LIST = "000000000000010001000000370000000800000001000000050000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000";
// Root struct whose pointer is a struct list of 1 element of 1 data word and 1 pointer to a 2 byte list.
const STRUCT_LIST_PTRS = "00000000000001000100000027000000040000000100010005000000000000000900000012000000000000000000000000000000000000004241000000000000";
// Root struct whose pointer is a pointer list of a struct, a null, a capability and a 3 byte list.
const MIXED_PTR_LIST = "000000000000010001000000260000000c0000000100000000000000000000000300000002000000050000001a00000012000000000000006869000000000000";
// Root struct of 1 data word and 2 capability pointers.
const CAP_FIELDS = "0000000001000200090000000000000003000000000000000300000001000000";
// Root struct whose 3 pointers all point to the same struct of 1 data word.
const DAG = "00000000000003000800000001000000040000000100000000000000010000005500000000000000";
// Root struct whose pointer is a struct list of 268435455 elements of 0 words.
const ZERO_SIZE_ELEMENTS = "00000000000001000100000007000000fcffff3f00000000";
// Root struct whose pointer is a far pointer to a 5 byte list in segment 1.
const FAR_CHILD = "0100000002000000020000000000000000000000000001000200000001000000010000002a0000000504030201000000";
// Root struct whose pointer is a double far pointer to a 5 byte list in segment 2.
const DOUBLE_FAR_CHILD = "02000000020000000200000001000000000000000000010006000000010000000200000002000000010000002a0000000504030201000000";
// Root struct whose pointer is a far pointer to a capability pointer.
const FAR_TO_CAP = "01000000020000000100000000000000000000000000010002000000010000000300000004000000";
// Root struct whose pointer has the reserved kind.
const UNKNOWN_POINTER = "00000000000001000700000000000000";
// Root struct whose pointer points past the segment.
const STRUCT_OOB = "0000000000000100d007000001000000";
// A 3 byte list as the root.
const LIST_ROOT = "010000001a0000006869000000000000";

const CASES: [string, "seg" | "flat", number, number, string[]][] = [
  [SMALL, "seg", 64, 64, ["total 3 0 [left 62]","root 1 [left 58]"]],
  [SMALL, "seg", 4, 64, ["total error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 0]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 0]"]],
  [SMALL, "seg", 5, 64, ["total 3 0 [left 3]","total error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 1]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 0]"]],
  [SMALL, "seg", 64, 64, ["target 3 0 [left 59]","root 1 [left 55]"]],
  [SMALL, "seg", 64, 64, ["ptarget:0 1 0 [left 59]","stotal:0 error expected ref->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected. [left 55]"]],
  [STRUCT_CHAIN, "seg", 64, 64, ["total 4 0 [left 62]","root 0 [left 59]"]],
  [STRUCT_CHAIN, "seg", 64, 3, ["total error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. [left 59]","root 0 [left 56]"]],
  [STRUCT_CHAIN, "seg", 64, 4, ["total 4 0 [left 62]","target 4 0 [left 56]"]],
  [STRUCT_CHAIN, "seg", 6, 64, ["total 4 0 [left 4]","root 0 [left 1]"]],
  [STRUCT_CHAIN, "seg", 64, 64, ["stotal:0 3 0 [left 61]","ptarget:0 3 0 [left 55]"]],
  [BIT_LIST, "seg", 64, 64, ["total 3 0 [left 62]","ltotal:0 2 0 [left 59]"]],
  [PADDED_STRUCT_LIST, "seg", 64, 64, ["total 4 0 [left 58]","ltotal:0 3 0 [left 51]","target 4 0 [left 41]"]],
  [PADDED_STRUCT_LIST, "seg", 8, 64, ["total error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 5]","root 0 [left 2]"]],
  [STRUCT_LIST_PTRS, "seg", 64, 64, ["total 5 0 [left 60]","target 5 0 [left 51]"]],
  [STRUCT_LIST_PTRS, "seg", 64, 2, ["total error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. [left 56]","root 0 [left 53]"]],
  [MIXED_PTR_LIST, "seg", 64, 64, ["total 7 1 [left 62]","ltotal:0 6 1 [left 59]","target 7 1 [left 50]"]],
  [CAP_FIELDS, "seg", 64, 64, ["total 3 2 [left 62]","target 3 2 [left 57]","ptarget:1 0 1 [left 52]"]],
  [CAP_FIELDS, "seg", 64, 1, ["total error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. [left 59]","ptarget:0 error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. [left 54]"]],
  [DAG, "seg", 64, 64, ["total 6 0 [left 62]","target 6 0 [left 54]"]],
  [DAG, "seg", 9, 64, ["total 6 0 [left 7]","root 0 [left 2]"]],
  [ZERO_SIZE_ELEMENTS, "seg", 64, 64, ["total 2 0 [left 62]","root 0 [left 59]"]],
  [ZERO_SIZE_ELEMENTS, "seg", 8388608, 64, ["total 2 0 [left 8388606]","root 0 [left 8388603]"]],
  [FAR_CHILD, "flat", 64, 64, ["total 2 0 [left 61]","target 2 0 [left 56]","ptarget:0 1 0 [left 51]"]],
  [FAR_CHILD, "flat", 5, 64, ["total 2 0 [left 2]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 0]"]],
  [DOUBLE_FAR_CHILD, "flat", 64, 64, ["total 2 0 [left 60]","target 2 0 [left 54]"]],
  [DOUBLE_FAR_CHILD, "flat", 6, 64, ["total 2 0 [left 2]","root error Exceeded message traversal limit.  See capnp::ReaderOptions. [left 0]"]],
  [FAR_TO_CAP, "flat", 64, 64, ["total 1 1 [left 61]","target 1 1 [left 57]"]],
  [UNKNOWN_POINTER, "seg", 64, 64, ["total error Unknown pointer type. [left 61]","target error Unknown pointer type. [left 58]","ptarget:0 error Unknown pointer type. [left 55]"]],
  [STRUCT_OOB, "seg", 64, 64, ["total error expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. [left 61]","ptarget:0 error expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. [left 58]"]],
  [LIST_ROOT, "seg", 64, 64, ["target 1 0 [left 61]","root error expected ref->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected. [left 59]"]],
];

describe("totalSize and targetSize against C++ 1.6.1", () => {
  for (const [hex, mode, traversalWords, depthLimit, expected] of CASES) {
    const steps = expected.map((line) => line.split(" ")[0]!);
    test(`${steps.join(",")} with ${traversalWords} words and nesting limit ${depthLimit} on ${hex.slice(0, 32)}`, () => {
      expect(run(mode, hex, traversalWords, depthLimit, steps)).toEqual(expected);
    });
  }
});

describe("totalSize and targetSize arguments", () => {
  test("a null struct and a null pointer count nothing", () => {
    const msg = Message.fromSegments([bytes("0000000000000000")]);
    const root = msg.root("struct");
    expect(totalSize(root)).toEqual({ wordCount: 0, capCount: 0 });
    expect(targetSize(msg)).toEqual({ wordCount: 0, capCount: 0 });
    expect(targetSize(root, 0)).toEqual({ wordCount: 0, capCount: 0 });
  });

  test("a pointer index past the pointer section counts nothing", () => {
    const msg = Message.fromSegments([bytes(SMALL)]);
    expect(targetSize(msg.root("struct"), 1)).toEqual({ wordCount: 0, capCount: 0 });
  });

  test("an element of a pointer list", () => {
    const msg = Message.fromSegments([bytes(MIXED_PTR_LIST)]);
    const list = msg.root("struct").getP(0, "list");
    expect([0, 1, 2, 3].map((i) => size(targetSize(list, i)))).toEqual(["1 0", "0 0", "0 1", "1 0"]);
  });

  test("a non-integer index is rejected", () => {
    const msg = Message.fromSegments([bytes(SMALL)]);
    expect(() => targetSize(msg.root("struct"), 0.5)).toThrow("targetSize needs an integer pointer index");
  });
});

// The golden address book counts 34 words in C++ 1.6.1, and the built 2 person
// book below counts 22.
describe("DynamicStruct totalSize", () => {
  const golden = join(dirname(fileURLToPath(import.meta.url)), "golden");
  const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "addressbook.cgr.bin"))));
  const schema = loader.resolveStruct("AddressBook");

  test("a reader of the golden address book", () => {
    const data = new Uint8Array(readFileSync(join(golden, "addressbook.bin")));
    const msg = Message.fromFlat(data, { traversalWords: 8388608 });
    expect(readDynamicRoot(msg, schema).totalSize()).toEqual({ wordCount: 34, capCount: 0 });
    expect(msg.remainingTraversal()).toBe(8388606);
  });

  test("a builder and a reader of the same message", () => {
    const b = new MessageBuilder();
    const root = initDynamicRoot(b, schema);
    const people = root.init("people", 2).asList();
    const alice = people.get(0).asStruct();
    alice.set("id", 123);
    alice.set("name", "Alice");
    alice.set("email", "alice@example.com");
    alice.init("phones", 1).asList().get(0).asStruct().set("number", "555-1212");
    const bob = people.get(1).asStruct();
    bob.set("id", 456);
    bob.set("name", "Bob");
    expect(root.totalSize()).toEqual({ wordCount: 22, capCount: 0 });
    expect(readDynamicRoot(Message.fromFlat(b.toFlat()), schema).totalSize()).toEqual({
      wordCount: 22,
      capCount: 0,
    });
  });
});
