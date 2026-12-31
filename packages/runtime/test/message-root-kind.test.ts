/**
 * A root pointer that is not a struct pointer, read the ways C++ reads a root.
 * Expected texts are Cap'n Proto 1.6.1 getRoot<CodeGeneratorRequest> (SchemaLoader
 * input), getRoot<AnyStruct>().canonicalize() and getRoot<AnyStruct>().as<DynamicStruct>().
 * C++ loads 0 nodes from a null root, a far pointer to a zero landing pad and a 0-word struct root.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  Message,
  PtrKind,
  SchemaLoader,
  canonicalize,
  readDynamicRoot,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));

const notStruct = (kind: number) =>
  `expected ref->kind() == WirePointer::STRUCT [${kind} == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected.`;

interface Case {
  name: string;
  /** Root segment words as [lo, hi]. */
  words: [number, number][];
  /** Wire kind C++ reports. */
  kind: number;
  /** PtrKind of an untyped Message.root(), or undefined when it throws the C++ text. */
  untyped?: PtrKind;
}

const cases: Case[] = [
  { name: "other with bits 2..31 set", words: [[0x7, 0]], kind: 3 },
  { name: "other with every low bit set", words: [[0xff, 0]], kind: 3 },
  { name: "other with high offset bits", words: [[0xfffffffb, 5]], kind: 3 },
  { name: "capability with nonzero B field", words: [[0x7, 5]], kind: 3 },
  { name: "far to an other pointer", words: [[0x0a, 0], [0x7, 0]], kind: 3 },
  {
    name: "double far to an other tag",
    words: [[0x0e, 0], [0x1a, 0], [0x7, 0], [0, 0]],
    kind: 3,
  },
  { name: "far to a far pointer", words: [[0x0a, 0], [0x0a, 0], [0, 0]], kind: 2 },
  { name: "capability", words: [[0x3, 0]], kind: 3, untyped: PtrKind.Cap },
  { name: "list", words: [[0x1, 0]], kind: 1, untyped: PtrKind.List },
  { name: "far to a list", words: [[0x0a, 0], [0x1, 0], [0, 0]], kind: 1, untyped: PtrKind.List },
];

function flat(words: [number, number][]): Uint8Array {
  const out = new Uint8Array(8 + 8 * words.length);
  const view = new DataView(out.buffer);
  view.setUint32(4, words.length, true);
  words.forEach(([lo, hi], i) => {
    view.setUint32(8 + 8 * i, lo, true);
    view.setUint32(12 + 8 * i, hi, true);
  });
  return out;
}

function errorOf(f: () => unknown): { code: string; message: string } {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    return { code: (e as CapnpError).code, message: (e as CapnpError).message };
  }
  throw new Error("expected a CapnpError");
}

const addressBook = () =>
  SchemaLoader.fromCgr(
    new Uint8Array(readFileSync(join(here, "golden", "addressbook.cgr.bin"))),
  ).resolveStruct("AddressBook");

describe("root pointer of the wrong kind", () => {
  for (const c of cases) {
    test(c.name, () => {
      const bytes = flat(c.words);
      const want = { code: "KIND", message: notStruct(c.kind) };
      if (c.untyped === undefined) {
        expect(errorOf(() => Message.fromFlat(bytes).root())).toEqual(want);
      } else {
        expect(Message.fromFlat(bytes).root().kind).toBe(c.untyped);
      }
      expect(errorOf(() => Message.fromFlat(bytes).root("struct"))).toEqual(want);
      expect(errorOf(() => new SchemaLoader().loadCgr(bytes))).toEqual(want);
      expect(errorOf(() => canonicalize(Message.fromFlat(bytes)))).toEqual(want);
      expect(errorOf(() => readDynamicRoot(Message.fromFlat(bytes), addressBook()))).toEqual(want);
    });
  }

  test("a null root still reads as an empty struct", () => {
    const bytes = flat([[0, 0]]);
    expect(Message.fromFlat(bytes).root().kind).toBe(PtrKind.Null);
    expect(readDynamicRoot(Message.fromFlat(bytes), addressBook()).ptr.kind).toBe(PtrKind.Null);
  });
});

describe("an empty CodeGeneratorRequest loads 0 nodes", () => {
  const empties: [string, [number, number][]][] = [
    ["null root", [[0, 0]]],
    ["far pointer to a zero landing pad", [[0x0a, 0], [0, 0]]],
    ["struct root of 0 words", [[0xfffffffc, 0]]],
  ];
  for (const [name, words] of empties) {
    test(name, () => {
      const loader = new SchemaLoader();
      loader.loadCgr(flat(words));
      expect(loader.allNodes()).toEqual([]);
      expect(loader.requestedFiles()).toEqual([]);
      expect(SchemaLoader.fromCgr(flat(words)).allNodes()).toEqual([]);
    });
  }

  test("a loader keeps its nodes across an empty request", () => {
    const loader = SchemaLoader.fromCgr(
      new Uint8Array(readFileSync(join(here, "golden", "addressbook.cgr.bin"))),
    );
    const before = loader.allNodes().length;
    loader.loadCgr(flat([[0, 0]]));
    expect(loader.allNodes().length).toBe(before);
    expect(loader.resolveStruct("AddressBook").getShortDisplayName()).toBe("AddressBook");
  });
});
