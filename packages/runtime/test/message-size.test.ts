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
  type RecoverableReadError,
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

function run(
  mode: "seg" | "flat",
  hex: string,
  traversalWords: number,
  depthLimit: number,
  steps: string[],
  recovering = false,
): string[] {
  const opts = { traversalWords, depthLimit };
  const recorded: string[] = [];
  const onRecoverable = recovering
    ? (e: RecoverableReadError) => void recorded.push(`${e.description} @ ${e.location}`)
    : undefined;
  const msg =
    mode === "flat"
      ? Message.fromFlat(bytes(hex), { ...opts, onRecoverable })
      : Message.fromSegments([bytes(hex)], opts);
  msg.onRecoverable = onRecoverable;
  return steps.map((name) => {
    let out: string;
    try {
      out = `${name} ${step(msg, name)}`;
    } catch (e) {
      out = `${name} error ${(e as Error).message}`;
    }
    out += ` [left ${msg.remainingTraversal()}]`;
    return recovering ? `${out} {${recorded.splice(0).join(" | ")}}` : out;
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

// With onRecoverable set, as with a recording kj::ExceptionCallback in C++, a
// malformed pointer is recorded and counts nothing, and the walk goes on. Each
// step lists the errors it recorded.
const RECOVERING_CASES: [string, "seg" | "flat", number, number, string[]][] = [
  // Root struct whose pointer has the reserved kind.
  ["00000000000001000700000000000000", "seg", 64, 64, ["total 1 0 [left 62] {Unknown pointer type. @ capnp/layout.c++:909}","target 1 0 [left 59] {Unknown pointer type. @ capnp/layout.c++:909}","ptarget:0 0 0 [left 56] {Unknown pointer type. @ capnp/layout.c++:909}"]],
  // Root struct whose pointer points past the segment.
  ["0000000000000100d007000001000000", "seg", 64, 64, ["total 1 0 [left 62] {expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:800}","ptarget:0 0 0 [left 59] {expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:800}"]],
  // A chain of 3 structs below the root, read with a nesting limit of 3.
  ["00000000000001000000000000000100000000000000010000000000010000004200000000000000", "seg", 64, 3, ["total 3 0 [left 62] {expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. @ capnp/layout.c++:786}","target 3 0 [left 57] {expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested. @ capnp/layout.c++:786}"]],
  // Root struct of a capability and a struct pointer past the segment.
  ["00000000000002000300000000000000d007000001000000", "seg", 64, 64, ["total 2 1 [left 62] {expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:800}","target 2 1 [left 58] {expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:800}"]],
  // Root struct whose byte list points past the segment.
  ["0000000000000100d10700001a000000", "seg", 64, 64, ["total 1 0 [left 62] {expected boundsCheck(segment, ptr, totalWords); Message contained out-of-bounds list pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:827}"]],
  // Root struct whose 50 element pointer list runs past the segment.
  ["00000000000001000100000096010000", "seg", 64, 64, ["total 1 0 [left 62] {expected boundsCheck(segment, ptr, count * WORDS_PER_POINTER); Message contained out-of-bounds list pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:838}"]],
  // Root struct whose 50 word struct list runs past the segment.
  ["000000000000010001000000970100000400000001000000", "seg", 64, 64, ["total 1 0 [left 62] {expected boundsCheck(segment, ptr, wordCount + POINTER_SIZE_IN_WORDS); Message contained out-of-bounds list pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:854}"]],
  // Root struct whose struct list tag claims more words than the list.
  ["0000000000000100010000000f00000008000000010000000500000000000000", "seg", 64, 64, ["total 1 0 [left 60] {expected actualSize <= wordCount [2 <= 1]; Struct list pointer's elements overran size. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:870}"]],
  // Root struct whose struct list tag is a list pointer.
  ["0000000000000100010000000f00000005000000020000000500000000000000", "seg", 64, 64, ["total 1 0 [left 60] {expected elementTag->kind() == WirePointer::STRUCT [1 == 0]; Don't know how to handle non-STRUCT inline composite. @ capnp/layout.c++:863}"]],
  // Root struct whose pointer list of a struct, a null, a capability and a 3 byte list is read with 8 words.
  ["000000000000010001000000260000000c0000000100000000000000000000000300000002000000050000001a00000012000000000000006869000000000000", "seg", 8, 64, ["total 6 1 [left 6] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153 | expected boundsCheck(segment, ptr, totalWords); Message contained out-of-bounds list pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:827}"]],
  // A null root.
  ["0000000000000000", "seg", 1, 0, ["target error expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds. [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153}"]],
  // A null root.
  ["0000000000000000", "seg", 0, 64, ["target 0 0 [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // Root struct whose far pointer names segment 7 of 2.
  ["01000000020000000100000000000000000000000000010002000000070000000000000000000000", "flat", 64, 64, ["total 1 0 [left 62] {expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment. @ capnp/layout.c++:580}","target 1 0 [left 59] {expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment. @ capnp/layout.c++:580}"]],
  // Root struct whose far pointer lands past segment 1.
  ["0100000002000000010000000000000000000000000001002a000000010000000000000000000000", "flat", 64, 64, ["total 1 0 [left 62] {expected boundsCheck(segment, ptr, padWords); Message contains out-of-bounds far pointer. This usually indicates that the input data was corrupted, used a different encoding than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin with. Note that this error is NOT due to a schema mismatch; the input is invalid regardless of schema. @ capnp/layout.c++:587}"]],
  // Root struct whose double far pad starts with a struct pointer.
  ["0200000002000000020000000100000000000000000001000600000001000000000000000000000000000000010000000100000000000000", "flat", 64, 64, ["total 1 0 [left 60] {expected pad->kind() == WirePointer::FAR [0 == 2]; Second word of double-far pad must be far pointer. @ capnp/layout.c++:610}"]],
  // Root struct whose double far pad names segment 9 of 2.
  ["010000000200000002000000000000000000000000000100060000000100000002000000090000000000000001000000", "flat", 64, 64, ["total 1 0 [left 60] {expected newSegment != nullptr [0 != nullptr]; Message contains double-far pointer to unknown segment. @ capnp/layout.c++:606}"]],
  // Root struct whose far pointer lands on another far pointer.
  ["0200000002000000010000000200000000000000000001000200000001000000020000000200000000000000010000000100000000000000", "flat", 64, 64, ["total 1 0 [left 61] {Unexpected FAR pointer. @ capnp/layout.c++:901}"]],
  // Root struct of 1 data word and a 3 byte list, with no budget for the root word.
  ["00000000010001008877665544332211010000001a0000000102030000000000", "seg", 0, 64, ["total 0 0 [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}","target 0 0 [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // Root struct of 1 data word and a 3 byte list, with budget for one root word charge.
  ["00000000010001008877665544332211010000001a0000000102030000000000", "seg", 1, 64, ["total error expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds. [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153}"]],
  // A null root read until the budget runs out.
  ["0000000000000000", "seg", 5, 64, ["target 0 0 [left 3] {}","target 0 0 [left 1] {}","total error expected WireHelpers::boundsCheck(segment, location, POINTER_SIZE_IN_WORDS); Root location out-of-bounds. [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153}","total 0 0 [left 0] {Exceeded message traversal limit.  See capnp::ReaderOptions. @ capnp/arena.c++:153 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // A flat message whose only segment is empty.
  ["0000000000000000", "flat", 64, 64, ["total 0 0 [left 64] {expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}","target 0 0 [left 64] {expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // A frame whose segment count wraps to 0.
  ["ffffffff00000000", "flat", 64, 64, ["total 0 0 [left 64] {expected segmentCount != 0 [0 != 0]; Message segment count too large, caused overflow. @ capnp/serialize.c++:47 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}","target 0 0 [left 64] {expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // A frame of 5 segments that ends inside its segment table.
  ["0400000001000000", "flat", 64, 64, ["total 0 0 [left 64] {expected array.size() >= offset [1 >= 3]; Message ends prematurely in segment table. @ capnp/serialize.c++:51 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // A frame whose first segment claims 100 words and has none.
  ["0000000064000000", "flat", 64, 64, ["total 0 0 [left 64] {expected array.size() - offset >= segmentSize [0 >= 100]; Message ends prematurely in first segment. @ capnp/serialize.c++:58 | expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}","target 0 0 [left 64] {expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer. @ capnp/message.c++:99}"]],
  // A frame whose second segment claims 9 words and has 2; the first segment holds a struct and a 3 byte list.
  ["0100000004000000090000000000000000000000010001008877665544332211010000001a000000010203000000000000000000000000000000000000000000", "flat", 64, 64, ["total 3 0 [left 62] {expected array.size() - offset >= segmentSize [2 >= 9]; Message ends prematurely. @ capnp/serialize.c++:73}","target 3 0 [left 57] {}"]],
];

describe("totalSize and targetSize with onRecoverable against C++ 1.6.1", () => {
  for (const [hex, mode, traversalWords, depthLimit, expected] of RECOVERING_CASES) {
    const steps = expected.map((line) => line.split(" ")[0]!);
    test(`${steps.join(",")} with ${traversalWords} words and nesting limit ${depthLimit} on ${hex.slice(0, 32)}`, () => {
      expect(run(mode, hex, traversalWords, depthLimit, steps, true)).toEqual(expected);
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
