/**
 * `canonicalize(message)` without limits reads through the message's own
 * limits, as C++ `AnyStruct::Reader::canonicalize` reads through its
 * `MessageReader`: the nesting limit applies and the words read come out of the
 * reader's traversal budget, shared with later reads. Expected values were
 * printed by canonical-reader-limits-oracle.c++ linked against capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Message, MessageBuilder, canonicalize, deepCopyPtrToSlot, isCanonical } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function run(seg: string, traversalWords: number, depthLimit: number, steps: string[]): string[] {
  const msg = Message.fromSegments([bytes(seg)], { traversalWords, depthLimit });
  return steps.map((step) => {
    try {
      if (step === "canon") return `canon ${canonicalize(msg).byteLength / 8}`;
      return `root ${msg.root().dwords}`;
    } catch (e) {
      return `${step} error ${(e as Error).message}`;
    }
  });
}

// Root struct of 1 data word and 1 pointer to a 3 byte list.
const SMALL = "00000000010001008877665544332211010000001a0000000102030000000000";
// Root struct of 1 data word and 1 pointer to a 5 element List(Void).
const VOID_LIST = "000000000100010088776655443322110100000028000000";
// Root struct of 1 data word and 1 pointer to a 536870911 element List(Void).
const HUGE_VOID_LIST = "0000000001000100887766554433221101000000f8ffffff";
// Root struct of 1 data word and 1 pointer to a 5 element composite list of 0d0p structs.
const ZERO_COMP_LIST = "0000000001000100887766554433221101000000070000001400000000000000";
// Root struct whose only pointer is a struct list of 1 element holding a bit list.
const BIT_LIST = "0000000000000100010000000f000000040000000000010001000000990000000700000000000000";
const TRAVERSAL = "error Exceeded message traversal limit.  See capnp::ReaderOptions.";

describe("canonicalize charges the message's traversal budget", () => {
  test.each([
    [4, "canon", ["canon " + TRAVERSAL]],
    [5, "canon canon", ["canon 4", "canon " + TRAVERSAL]],
    [7, "canon canon", ["canon 4", "canon " + TRAVERSAL]],
    [8, "canon canon", ["canon 4", "canon 4"]],
    [6, "canon root", ["canon 4", "root " + TRAVERSAL]],
    [7, "canon root", ["canon 4", "root 1"]],
    [8, "root canon", ["root 1", "canon " + TRAVERSAL]],
    [9, "root canon", ["root 1", "canon 4"]],
    [10, "canon canon canon", ["canon 4", "canon 4", "canon " + TRAVERSAL]],
    [11, "canon canon canon", ["canon 4", "canon 4", "canon 4"]],
  ] as const)("budget %d, steps %s", (budget, steps, expected) => {
    expect(run(SMALL, budget, 64, steps.split(" "))).toEqual([...expected]);
  });
});

describe("canonicalize refunds the root struct before it charges deferred words", () => {
  const SHAPES = {
    "void list": VOID_LIST,
    "huge void list": HUGE_VOID_LIST,
    "zero-size structs": ZERO_COMP_LIST,
  };
  test.each([
    ["void list", 5, "canon root", ["canon " + TRAVERSAL, "root " + TRAVERSAL]],
    ["void list", 6, "canon root", ["canon " + TRAVERSAL, "root 1"]],
    ["void list", 7, "canon root", ["canon 3", "root " + TRAVERSAL]],
    [
      "void list",
      6,
      "canon root root root",
      ["canon " + TRAVERSAL, "root 1", "root " + TRAVERSAL, "root " + TRAVERSAL],
    ],
    ["zero-size structs", 6, "canon root", ["canon " + TRAVERSAL, "root " + TRAVERSAL]],
    ["zero-size structs", 7, "canon root", ["canon " + TRAVERSAL, "root 1"]],
    ["zero-size structs", 8, "canon root", ["canon 4", "root " + TRAVERSAL]],
    ["huge void list", 6, "canon root root", ["canon " + TRAVERSAL, "root 1", "root " + TRAVERSAL]],
    [
      "huge void list",
      8,
      "canon canon root root",
      ["canon " + TRAVERSAL, "canon " + TRAVERSAL, "root 1", "root " + TRAVERSAL],
    ],
  ] as const)("%s, budget %d, steps %s", (shape, budget, steps, expected) => {
    expect(run(SHAPES[shape], budget, 64, steps.split(" "))).toEqual([...expected]);
  });

  test("a failing canonicalize repeated on one message never raises its budget", () => {
    const msg = Message.fromSegments([bytes(HUGE_VOID_LIST)]);
    const start = msg.remainingTraversal();
    let prev = start;
    for (let i = 0; i < 10_000; i++) {
      expect(() => canonicalize(msg)).toThrow("Exceeded message traversal limit");
      const left = msg.remainingTraversal();
      expect(left).toBeLessThanOrEqual(prev);
      prev = left;
    }
    expect(prev).toBeLessThan(start);
  });
});

describe("canonicalize keeps the copy reads before the one that fails", () => {
  const SHAPES = {
    // Root struct of 2 pointers: a List(Void) of 3, then a List(Void) of 100.
    "2 void lists": "000000000000020001000000180000000100000020030000",
    // Root struct of 3 pointers: a List(Void) of 2, 5 zero-size composite
    // elements, and a struct of 1 data word.
    "void, zero-size and struct":
      "000000000000030001000000100000000500000007000000040000000100000014000000000000001122334455667788",
    // Root struct of 2 pointers: a far pointer to a List(Void) of 3, then a
    // List(Void) of 50.
    "far void list": "00000000000002001a0000000000000001000000900100000100000018000000",
  };
  test.each([
    ["2 void lists", 8, ["canon " + TRAVERSAL, "root " + TRAVERSAL, "root " + TRAVERSAL]],
    ["2 void lists", 10, ["canon " + TRAVERSAL, "root 0", "root " + TRAVERSAL]],
    ["2 void lists", 12, ["canon " + TRAVERSAL, "root 0", "root " + TRAVERSAL]],
    [
      "void, zero-size and struct",
      10,
      ["canon " + TRAVERSAL, "root " + TRAVERSAL, "root " + TRAVERSAL],
    ],
    ["void, zero-size and struct", 12, ["canon 6", "root " + TRAVERSAL, "root " + TRAVERSAL]],
    ["far void list", 8, ["canon " + TRAVERSAL, "root " + TRAVERSAL, "root " + TRAVERSAL]],
    ["far void list", 12, ["canon " + TRAVERSAL, "root 0", "root " + TRAVERSAL]],
  ] as const)("%s, budget %d", (shape, budget, expected) => {
    expect(run(SHAPES[shape], budget, 64, ["canon", "root", "root"])).toEqual([...expected]);
  });
});

describe("canonicalize uses the message's nesting limit", () => {
  test("limit 2 rejects", () => {
    expect(run(BIT_LIST, 8_000_000, 2, ["canon"])).toEqual([
      "canon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.",
    ]);
  });

  test("limit 3 accepts", () => {
    expect(run(BIT_LIST, 8_000_000, 3, ["canon"])).toEqual(["canon 5"]);
  });
});

describe("explicit limits", () => {
  test("replace the message's limits and leave its budget alone", () => {
    const msg = Message.fromSegments([bytes(BIT_LIST)], { depthLimit: 2, traversalWords: 4 });
    expect(canonicalize(msg, {}).byteLength).toBe(40);
    expect(msg.remainingTraversal()).toBe(4);
    expect(() => canonicalize(msg, { depthLimit: 2 })).toThrow("too deeply-nested");
    expect(msg.remainingTraversal()).toBe(4);
  });

  test("null means no explicit limits, like undefined", () => {
    const msg = Message.fromSegments([bytes(BIT_LIST)], { depthLimit: 2 });
    expect(() => canonicalize(msg, null)).toThrow("too deeply-nested");
    const ok = Message.fromSegments([bytes(BIT_LIST)], { depthLimit: 3, traversalWords: 100 });
    const start = ok.remainingTraversal();
    expect(canonicalize(ok, null)).toEqual(canonicalize(Message.fromSegments([bytes(BIT_LIST)])));
    expect(ok.remainingTraversal()).toBeLessThan(start);
  });
});

// Root struct of 1 data word and 1 pointer to a struct of 1 data word.
const CHILD = "00000000010001002a0000000000000000000000010000000700000000000000";
const NESTING: [number, string[]][] = [
  [
    -2147483648,
    [
      "root error expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "child error expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "canon error expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "iscanon error expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "copy error expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    ],
  ],
  [
    -5,
    [
      "root error expected nestingLimit > 0 [-5 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "child error expected nestingLimit > 0 [-5 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "canon error expected nestingLimit > 0 [-5 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "iscanon error expected nestingLimit > 0 [-5 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "copy error expected nestingLimit > 0 [-5 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    ],
  ],
  [
    -1,
    [
      "root error expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "child error expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "canon error expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "iscanon error expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "copy error expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    ],
  ],
  [
    0,
    [
      "root error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "child error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "canon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "iscanon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "copy error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    ],
  ],
  [
    1,
    [
      "root 1",
      "child error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "canon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.",
      "iscanon error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
      "copy error expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    ],
  ],
  [
    2,
    [
      "root 1",
      "child 1",
      "canon 4",
      "iscanon 1",
      "copy ok",
    ],
  ],
];

function runEach(seg: string, depthLimit: number, steps: string[]): string[] {
  return steps.map((step) => {
    const msg = Message.fromSegments([bytes(seg)], { depthLimit });
    try {
      if (step === "canon") return `canon ${canonicalize(msg).byteLength / 8}`;
      if (step === "iscanon") return `iscanon ${isCanonical(msg) ? 1 : 0}`;
      if (step === "copy") {
        const b = new MessageBuilder();
        deepCopyPtrToSlot(b, b.rootSlot(), msg.root(), 0);
        return "copy ok";
      }
      if (step === "child") return `child ${msg.root().readStructPointer(0).dwords}`;
      return `root ${msg.root().dwords}`;
    } catch (e) {
      return `${step} error ${(e as Error).message}`;
    }
  });
}

describe("nesting limit of 0 or less", () => {
  test("every read reports the limit as given, as a C++ int", () => {
    for (const [limit, expected] of NESTING) {
      expect(runEach(CHILD, limit, ["root", "child", "canon", "iscanon", "copy"])).toEqual(expected);
    }
  });
});

describe("root with onRecoverable", () => {
  function recovering(msg: Message): string[] {
    const recorded: string[] = [];
    msg.onRecoverable = (e) => void recorded.push(e.description);
    return recorded;
  }

  // capnp 1.6.1 records the read and the missing root, then copies the empty
  // struct, unless the budget pays for the root word and not its target.
  test("a root the budget cannot pay for copies the empty struct, or throws at a budget of 1", () => {
    const traversal = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
    const noRoot =
      "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.";
    const empty = Message.fromSegments([bytes(SMALL)], { traversalWords: 0 });
    const emptyRecorded = recovering(empty);
    expect(canonicalize(empty)).toEqual(bytes("fcffffff00000000"));
    expect(emptyRecorded).toEqual([traversal, noRoot]);
    expect(empty.remainingTraversal()).toBe(0);

    const one = Message.fromSegments([bytes(SMALL)], { traversalWords: 1 });
    const oneRecorded = recovering(one);
    expect(() => canonicalize(one)).toThrow("Root location out-of-bounds.");
    expect(oneRecorded).toEqual([traversal]);
    expect(one.remainingTraversal()).toBe(0);
  });

  test("a message without a root pointer copies the empty struct", () => {
    const msg = Message.fromFlat(bytes("0000000000000000"));
    const recorded = recovering(msg);
    expect(canonicalize(msg)).toEqual(bytes("fcffffff00000000"));
    expect(recorded).toEqual([
      "expected segment != nullptr && segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.",
    ]);
  });
});

describe("canonicalize with onRecoverable like capnp 1.6.1", () => {
  // Expected outcome and first record from size-oracle (REC=1) linked against
  // capnp 1.6.1, and the bytes from capnp 1.6.1 `convert binary:canonical`.
  const NOT_CANONICAL = "expected builder.isCanonical()";
  const STRUCT_OOB =
    "expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer.";
  const LIST_AFTER_NULL = "00000000000002000000000000000000010000001a0000000102030000000000";
  const cases: [string, string, number, string, string][] = [
    [
      "a struct past the nesting limit",
      "00000000000001000000000000000100000000000000010000000000010000004200000000000000",
      1,
      "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.",
      NOT_CANONICAL,
    ],
    [
      "a capability as the last pointer",
      "000000000100010011000000000000000300000000000000",
      64,
      "Cannot create a canonical message with a capability",
      NOT_CANONICAL,
    ],
    [
      "an out-of-bounds struct as the last pointer",
      "0000000000000200010000001a00000090010000010000000102030000000000",
      64,
      STRUCT_OOB,
      NOT_CANONICAL,
    ],
    [
      "a capability before a list",
      "00000000000002000300000000000000010000001a0000000102030000000000",
      64,
      "Cannot create a canonical message with a capability",
      LIST_AFTER_NULL,
    ],
    [
      "an out-of-bounds struct before a list",
      "00000000000002009001000001000000010000001a0000000102030000000000",
      64,
      STRUCT_OOB,
      LIST_AFTER_NULL,
    ],
  ];

  test.each(cases)("%s", (_name, seg, depthLimit, firstRecord, expected) => {
    const msg = Message.fromSegments([bytes(seg)], { traversalWords: 1000, depthLimit });
    const recorded: string[] = [];
    msg.onRecoverable = (e) => void recorded.push(e.description);
    let got: string;
    try {
      got = Array.from(canonicalize(msg), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch (e) {
      got = (e as Error).message;
    }
    expect(got).toBe(expected);
    expect(recorded[0]!.startsWith(firstRecord)).toBe(true);
  });
});

describe("canonicalize with onRecoverable past the copy buffer like capnp 1.6.1", () => {
  // size-oracle (REC=1) linked against capnp 1.6.1: canonicalize of a message
  // whose totalSize stops on the traversal budget. The copy then writes more
  // words than the `totalSize() + 1` word buffer holds, or still fits it.
  const BUFFER = "expected !allocated; FlatMessageBuilder's buffer was not large enough.";
  const TRAVERSAL = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
  const listText = "0000000000000100010000000e000000010000001a0000006869000000000000";
  const listStruct =
    "0000000000000100010000000e000000010000000f000000040000000000010000000000010000003400000000000000";
  const cases: [string, string, number, number, string | number, string | undefined][] = [
    ["a text list in a pointer list, budget 3", listText, 3, 64, BUFFER, TRAVERSAL],
    ["a text list in a pointer list, budget 4", listText, 4, 64, BUFFER, TRAVERSAL],
    ["a text list in a pointer list, budget 5", listText, 5, 64, 4, undefined],
    ["a struct list too deep for the copy, budget 5", listStruct, 5, 3, BUFFER, TRAVERSAL],
    ["a struct list in a pointer list, budget 4", listStruct, 4, 64, 3, TRAVERSAL],
    ["a root the budget cannot read", "000000000000020022110000000000004433000000000000", 2, 64, 1, TRAVERSAL],
  ];

  test.each(cases)("%s", (_name, seg, traversalWords, depthLimit, expected, firstRecord) => {
    const msg = Message.fromSegments([bytes(seg)], { traversalWords, depthLimit });
    const recorded: string[] = [];
    msg.onRecoverable = (e) => void recorded.push(e.description);
    let got: string | number;
    try {
      got = canonicalize(msg).byteLength / 8;
    } catch (e) {
      got = (e as Error).message;
    }
    expect(got).toBe(expected);
    expect(recorded[0]).toBe(firstRecord);
  });
});

describe("canonicalize with onRecoverable and a small traversal limit like capnp 1.6.1", () => {
  // golden/canonical-small-limits-161.txt: a CASE line gives the name, the
  // traversal and nesting limits and the framed message; the RESULT lines
  // that follow are what canonical-small-limits-oracle.c++ linked against
  // capnp 1.6.1 prints for it, ending with each recorded error. The records
  // are compared where the size walk finds no fault and only the copy runs
  // past the budget. In the other cases C++ reports the copy faults a second
  // time after the size walk, and capnp-ts reports them once.
  const copyOnlyFaults = new Set([
    "a List(Void) copy past the budget after the size walk fits",
    "a padded struct list copy past the budget after the size walk fits",
  ]);
  // Here the size walk and the copy each find a different fault. The records
  // are compared as a set, with the C++ copy report of the size walk's fault
  // (worded as copyPointer words it) counted once.
  const mixedFaults = new Set([
    "an out-of-bounds struct beside a List(Void) copy past the budget",
    "a List(Void) copy past the budget beside an out-of-bounds struct, left out of canonical form",
  ]);
  const sizeWalkWording = (record: string) => record.replace("(srcSegment, ptr, src->", "(segment, ptr, ref->");
  const cases: [string, number, number, string, string[]][] = [];
  for (const line of readFileSync(join(import.meta.dir, "golden", "canonical-small-limits-161.txt"), "utf8").split("\n")) {
    const cols = line.split("\t");
    if (cols[0] === "CASE") cases.push([cols[1]!, Number(cols[2]), Number(cols[3]), cols[4]!, []]);
    else if (cols[0] === "RESULT") {
      const name = cases.at(-1)![0];
      if (!cols[1]!.startsWith("rec ") || copyOnlyFaults.has(name)) cases.at(-1)![4].push(cols[1]!);
      else if (mixedFaults.has(name)) {
        const record = sizeWalkWording(cols[1]!);
        if (!cases.at(-1)![4].includes(record)) cases.at(-1)![4].push(record);
      }
    }
  }

  test.each(cases)("%s", (name, traversalWords, depthLimit, hex, expected) => {
    const records: string[] = [];
    const msg = Message.fromFlat(bytes(hex), {
      traversalWords,
      depthLimit,
      onRecoverable: (e) => void records.push(`rec ${e.description}`),
    });
    let got: string;
    try {
      got = `canon ${Buffer.from(canonicalize(msg)).toString("hex")}`;
    } catch (e) {
      got = `canon THROW ${(e as Error).message}`;
    }
    if (mixedFaults.has(name)) {
      expect([got, `left ${msg.traversalLeft}`]).toEqual(expected.slice(0, 2));
      expect(records.map(sizeWalkWording).sort()).toEqual(expected.slice(2).sort());
      return;
    }
    const compared = copyOnlyFaults.has(name) ? records : [];
    expect([got, `left ${msg.traversalLeft}`, ...compared]).toEqual(expected);
  });

  test("an error thrown by the handler during the copy comes out of canonicalize", () => {
    const hex = cases.find(([name]) => name === "a List(Void) copy past the budget after the size walk fits")![3];
    const thrown = new Error("stop");
    const msg = Message.fromFlat(bytes(hex), {
      traversalWords: 8,
      depthLimit: 64,
      onRecoverable: () => {
        throw thrown;
      },
    });
    expect(() => canonicalize(msg)).toThrow(thrown);
  });
});
