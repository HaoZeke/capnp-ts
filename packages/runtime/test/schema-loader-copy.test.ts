import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Message, type Ptr, SchemaLoader, TypeKind } from "../src/index.ts";

// C++ 1.6.1 SchemaLoader::load copies each node, which checks every pointer
// in it, then validates the copy and builds its dependencies. Each case edits
// one word of the compiled dynamic-kitchen.capnp request and loads its nodes in
// order, as `capnp compile` hands them to a plugin. The expected results are
// from loading the same bytes with C++ 1.6.1 (FlatArrayMessageReader, then
// SchemaLoader::load per node). Set DUMP_SCHEMA_COPY_CASES to a file to write
// the cases as `name<TAB>hex` lines for that oracle.

const here = dirname(fileURLToPath(import.meta.url));
const CGR = new Uint8Array(readFileSync(join(here, "golden", "dynamic-kitchen.cgr.bin")));

interface Located {
  readonly msg: Message;
  node(suffix: string): Ptr;
  field(node: Ptr, name: string): Ptr;
}

function locate(msg: Message): Located {
  const nodes = msg.root().getP(0);
  return {
    msg,
    node(suffix) {
      for (let i = 0; i < nodes.listLen(); i++) {
        const n = nodes.listGetP(i);
        if (n.getText(0).endsWith(suffix)) return n;
      }
      throw new Error(`no node ${suffix}`);
    },
    field(node, name) {
      const fields = node.getP(3);
      for (let i = 0; i < fields.listLen(); i++) {
        const f = fields.listGetP(i);
        if (f.getText(0) === name) return f;
      }
      throw new Error(`no field ${name}`);
    },
  };
}

function view(msg: Message, seg: number): DataView {
  const data = msg.segs[seg]!.data;
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

/** Overwrite pointer slot `k` of struct `p` with the wire word (lo, hi). */
function setPointer(msg: Message, p: Ptr, k: number, lo: number, hi: number): void {
  const at = (p.word + p.dwords + k) * 8;
  const dv = view(msg, p.seg);
  dv.setUint32(at, lo >>> 0, true);
  dv.setUint32(at + 4, hi >>> 0, true);
}

function setU16(msg: Message, p: Ptr, byte: number, value: number): void {
  view(msg, p.seg).setUint16(p.word * 8 + byte, value, true);
}

/** A struct pointer in slot `k` of `p` back to `p` itself. */
function selfPointer(msg: Message, p: Ptr, k: number): void {
  const offset = p.word - (p.word + p.dwords + k + 1);
  setPointer(msg, p, k, (offset << 2) & ~3, p.dwords | (p.pwords << 16));
}

const EMPTY_STRUCT = [0xfffffffc, 0] as const;
const EMPTY_LIST = [1, 0] as const;

interface Case {
  readonly name: string;
  readonly edit: (at: Located) => void;
  /** C++ 1.6.1 result: node count loaded, or the start of its error text. */
  readonly cpp: { readonly ok: number } | { readonly err: string };
  /** Substring of the capnp-ts error. */
  readonly ts?: string;
}

const NODE_COUNT = 30;

const cases: readonly Case[] = [
  { name: "unchanged", edit: () => {}, cpp: { ok: NODE_COUNT } },
  {
    name: "group-slot-unknown-pointer",
    edit: (at) => setPointer(at.msg, at.field(at.node(":KitchenSink"), "meta"), 2, 7, 0),
    cpp: { err: "Unknown pointer type." },
    ts: "Unknown pointer type.",
  },
  {
    name: "group-slot-out-of-bounds-struct",
    edit: (at) =>
      setPointer(at.msg, at.field(at.node(":KitchenSink"), "meta"), 2, 0x100000 << 2, 1),
    cpp: { err: "expected boundsCheck(segment, ptr, ref->structRef.wordSize()); Message contained out-of-bounds struct pointer." },
    ts: "Message contained out-of-bounds struct pointer.",
  },
  {
    name: "group-slot-far-unknown-segment",
    edit: (at) => setPointer(at.msg, at.field(at.node(":KitchenSink"), "meta"), 2, 2, 9),
    cpp: { err: "expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment." },
    ts: "far pointer to unknown segment",
  },
  {
    name: "group-slot-cycle",
    edit: (at) => selfPointer(at.msg, at.field(at.node(":KitchenSink"), "meta"), 2),
    cpp: { err: "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested." },
    ts: "Message is too deeply-nested.",
  },
  {
    name: "group-slot-capability",
    edit: (at) => setPointer(at.msg, at.field(at.node(":KitchenSink"), "meta"), 2, 3, 0),
    cpp: { err: "Message contained invalid capability pointer." },
    ts: "Message contained invalid capability pointer.",
  },
  {
    name: "parameters-struct",
    edit: (at) => setPointer(at.msg, at.node(":Envelope"), 5, ...EMPTY_STRUCT),
    cpp: { err: "expected ref->kind() == WirePointer::LIST [0 == 1]; Schema mismatch: Message contains non-list pointer where list pointer was expected." },
    ts: "non-list pointer where list pointer was expected",
  },
  {
    name: "parameters-bit-list",
    edit: (at) => setPointer(at.msg, at.node(":Envelope"), 5, 1, 1 | (8 << 3)),
    cpp: { err: "Found bit list where struct list was expected; upgrading boolean lists to structs is no longer supported." },
    ts: "Found bit list where struct list was expected",
  },
  {
    name: "struct-type-brand-list",
    edit: (at) => {
      const type = at.field(at.node(":KitchenSink"), "defaultTag").getP(2);
      setPointer(at.msg, type, 0, ...EMPTY_LIST);
    },
    cpp: { err: "expected ref->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected." },
    ts: "non-struct pointer where struct pointerwas expected",
  },
  {
    name: "method-param-brand-list",
    edit: (at) => {
      const method = at.node(":BaseService").getP(3).listGetP(0);
      setPointer(at.msg, method, 2, ...EMPTY_LIST);
    },
    cpp: { err: "expected ref->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected." },
    ts: "non-struct pointer where struct pointerwas expected",
  },
  {
    name: "type-tag-unknown",
    edit: (at) => {
      const type = at.field(at.node(":KitchenSink"), "i8").getP(2);
      setU16(at.msg, type, 0, 19);
    },
    cpp: { err: "Supposedly-unreachable branch executed." },
    ts: "Supposedly-unreachable branch executed.",
  },
  {
    name: "list-element-type-tag-unknown",
    edit: (at) => {
      const type = at.field(at.node(":KitchenSink"), "defaultNums").getP(2);
      setU16(at.msg, type.getP(0), 0, 19);
    },
    cpp: { err: "Supposedly-unreachable branch executed." },
    ts: "Supposedly-unreachable branch executed.",
  },
  {
    name: "any-pointer-kind-unknown",
    edit: (at) => {
      const field = at.field(at.node(":KitchenSink"), "title");
      const type = field.getP(2);
      setU16(at.msg, type, 0, TypeKind.AnyPointer);
      setU16(at.msg, type, 8, 3);
      setU16(at.msg, field.getP(3), 0, TypeKind.AnyPointer);
    },
    cpp: { err: "Supposedly-unreachable branch executed." },
    ts: "Supposedly-unreachable branch executed.",
  },
  {
    name: "annotation-type-tag-unknown",
    edit: (at) => setU16(at.msg, at.node(":docTag").getP(3), 0, 19),
    cpp: { ok: NODE_COUNT },
  },
  {
    name: "text-default-struct",
    edit: (at) => {
      const value = at.field(at.node(":KitchenSink"), "title").getP(3);
      setPointer(at.msg, value, 0, ...EMPTY_STRUCT);
    },
    cpp: { ok: NODE_COUNT },
  },
  {
    name: "data-default-struct",
    edit: (at) => {
      const value = at.field(at.node(":KitchenSink"), "raw").getP(3);
      setPointer(at.msg, value, 0, ...EMPTY_STRUCT);
    },
    cpp: { ok: NODE_COUNT },
  },
  {
    name: "nested-node-name-struct",
    edit: (at) => {
      const nested = at.node("dynamic-kitchen.capnp").getP(1).listGetP(0);
      setPointer(at.msg, nested, 0, ...EMPTY_STRUCT);
    },
    cpp: { ok: NODE_COUNT },
  },
  {
    name: "annotations-byte-list",
    // A byte list of the 8 bytes of the pointer word itself.
    edit: (at) => setPointer(at.msg, at.node(":KitchenSink"), 2, 0xfffffffd, 2 | (8 << 3)),
    cpp: { ok: NODE_COUNT },
  },
  {
    name: "implicit-parameters-struct",
    edit: (at) => {
      const method = at.node(":BaseService").getP(3).listGetP(0);
      setPointer(at.msg, method, 4, ...EMPTY_STRUCT);
    },
    cpp: { ok: NODE_COUNT },
  },
];

function caseBytes(c: Case): Uint8Array {
  const bytes = new Uint8Array(CGR);
  c.edit(locate(Message.viewFlat(bytes)));
  return bytes;
}

function loadAll(bytes: Uint8Array): number {
  const nodes = Message.fromFlat(bytes).root().getP(0);
  const loader = new SchemaLoader();
  for (let i = 0; i < nodes.listLen(); i++) loader.loadNode(nodes.listGetP(i));
  return nodes.listLen();
}

const dump = process.env.DUMP_SCHEMA_COPY_CASES;
if (dump) {
  writeFileSync(
    dump,
    cases.map((c) => `${c.name}\t${Buffer.from(caseBytes(c)).toString("hex")}\n`).join(""),
  );
}

describe("SchemaLoader.loadNode accepts the nodes C++ SchemaLoader::load accepts", () => {
  for (const c of cases) {
    test(c.name, () => {
      const bytes = caseBytes(c);
      if ("ok" in c.cpp) {
        expect(loadAll(bytes)).toBe(c.cpp.ok);
      } else {
        expect(() => loadAll(bytes)).toThrow(c.ts!);
      }
    });
  }
});

describe("parts C++ load does not read are decoded on use", () => {
  function loadNamed(c: string, suffix: string): SchemaLoader {
    const bytes = caseBytes(cases.find((x) => x.name === c)!);
    const nodes = Message.fromFlat(bytes).root().getP(0);
    const loader = new SchemaLoader();
    for (let i = 0; i < nodes.listLen(); i++) loader.loadNode(nodes.listGetP(i));
    expect(loader.allNodes().some((s) => s.displayName.endsWith(suffix))).toBe(true);
    return loader;
  }

  test("a Text default that is not a text pointer throws when it is read", () => {
    const loader = loadNamed("text-default-struct", ":KitchenSink");
    const sink = loader.allNodes().find((s) => s.displayName.endsWith(":KitchenSink"))!;
    const field = sink.asStruct().getFieldByName("title");
    expect(field.defaultValue.which).toBe("text");
    expect(() => (field.defaultValue as { value: string }).value).toThrow(
      "non-list pointer where text was expected",
    );
  });

  test("a nested node name that is not text throws when the nested nodes are read", () => {
    const loader = loadNamed("nested-node-name-struct", "dynamic-kitchen.capnp");
    const file = loader.allNodes().find((s) => s.displayName.endsWith("dynamic-kitchen.capnp"))!;
    expect(() => file.nestedNodes).toThrow("non-list pointer where text was expected");
  });

  test("an undamaged load reads defaults and nested names", () => {
    const loader = loadNamed("unchanged", ":KitchenSink");
    const sink = loader.allNodes().find((s) => s.displayName.endsWith(":KitchenSink"))!;
    const title = sink.asStruct().getFieldByName("title").defaultValue;
    expect(title.which === "text" && title.value).toBe("untitled");
    const raw = sink.asStruct().getFieldByName("raw").defaultValue;
    expect(raw.which === "data" && [...raw.value]).toEqual([0xca, 0xfe]);
    const file = loader.allNodes().find((s) => s.displayName.endsWith("dynamic-kitchen.capnp"))!;
    expect(file.nestedNodes.map((n) => n.name)).toContain("KitchenSink");
  });
});
