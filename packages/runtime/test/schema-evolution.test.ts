/**
 * Schema evolution matrix against Cap'n Proto C++ 1.6.1.
 *
 * Each row of golden/schema-evolution-161.txt is a message one schema wrote
 * and what a reader with another schema of schema-evolution.capnp sees in
 * C++ 1.6.1. The rows come from schema-evolution-oracle.c++:
 *
 *   capnp compile -oc++ schema-evolution.capnp
 *   g++ -std=c++17 -O2 schema-evolution-oracle.c++ schema-evolution.capnp.c++ -I. \
 *     -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib \
 *     -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -pthread -o oracle
 *   ./oracle > golden/schema-evolution-161.txt
 *   capnp compile -o- schema-evolution.capnp > golden/schema-evolution.cgr.bin
 *
 * golden/schema-evolution-builder-161.txt comes from `./oracle builder`. Each
 * row opens the list of a message for writing with another schema, sets
 * element 0, and records the result and the canonical bytes afterwards.
 *
 * The test reads each message through the dynamic API with the reader schema,
 * and through the Ptr list getters for primitive and Text lists, and formats
 * the result as the oracle does. An error row matches when the CapnpError
 * message ends with the text C++ gives after its check expression, or equals
 * the whole C++ description when it names the check too.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  type DynamicListBuilder,
  type DynamicListReader,
  type DynamicStructReader,
  type DynamicValueReader,
  Message,
  MessageBuilder,
  type Type,
  type Ptr,
  SchemaLoader,
  canonicalize,
  f32ToBits,
  f64ToBits,
  readDynamicRoot,
  upgradeDynamicRoot,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const loader = SchemaLoader.fromCgr(
  new Uint8Array(readFileSync(join(here, "golden", "schema-evolution.cgr.bin"))),
);

interface Row {
  name: string;
  writer: string;
  reader: string;
  bytes: Uint8Array;
  expected: string;
}

function hexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const rows: Row[] = readFileSync(join(here, "golden", "schema-evolution-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const [name, hex, expected] = line.split("|") as [string, string, string];
    const [writer, reader] = name.split(">") as [string, string];
    return { name, writer, reader, bytes: hexBytes(hex), expected };
  });

interface BuilderRow extends Row {
  canonical: string;
}

const builderRows: BuilderRow[] = readFileSync(join(here, "golden", "schema-evolution-builder-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const [name, hex, expected, canonical] = line.split("|") as [string, string, string, string];
    const [writer, reader] = name.split(">") as [string, string];
    return { name, writer, reader, bytes: hexBytes(hex), expected, canonical };
  });

const hex = (n: number | bigint, width: number) => n.toString(16).padStart(width, "0");
const f32 = (bits: number) => `f${hex(bits >>> 0, 8)}`;
const f64 = (bits: bigint) => `d${hex(bits, 16)}`;

function txt(s: string): string {
  let out = '"';
  for (const b of new TextEncoder().encode(s)) {
    if (b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c) out += String.fromCharCode(b);
    else out += `\\x${hex(b, 2)}`;
  }
  return `${out}"`;
}

function dat(d: Uint8Array): string {
  let out = "0x";
  for (const b of d) out += hex(b, 2);
  return out;
}

function list<T>(n: number, at: (i: number) => T, f: (v: T) => string): string {
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(f(at(i)));
  return `n=${n}:${parts.join(",")}`;
}

function value(v: DynamicValueReader, t: Type): string {
  if (t.isBool()) return v.asBool() ? "1" : "0";
  if (t.isFloat32()) return f32(v.asFloat32Bits());
  if (t.isFloat64()) return f64(v.asFloat64Bits());
  if (t.isText()) return txt(v.asText());
  if (t.isData()) return dat(v.asData());
  return String(v.asBigInt());
}

function dynList(l: DynamicListReader, f?: (v: DynamicValueReader) => string): string {
  const t = l.getSchema().getElementType();
  return list(l.size(), (i) => l.get(i), f ?? ((v) => value(v, t)));
}

function field(s: DynamicStructReader, name: string): string {
  return value(s.get(name), s.getSchema().getFieldByName(name).getType());
}

function fields(s: DynamicStructReader, names: string[]): string {
  return `{${names.map((n) => field(s, n)).join(",")}}`;
}

function newScalars(s: DynamicStructReader): string {
  const l = s.get("l").asList();
  return (
    `{a=${field(s, "a")},e=${field(s, "e")},c=${field(s, "c")},d=${field(s, "d")}` +
    `,b=${field(s, "b")},f=${field(s, "f")},t=${field(s, "t")}` +
    `,p.x=${field(s.get("p").asStruct(), "x")},l=[${dynList(l)}]}`
  );
}

const STRUCT_FIELDS: Record<string, string[]> = {
  LSU8: ["a", "b"],
  LSU16: ["a", "b"],
  LSU32: ["a", "b", "t"],
  LSU64: ["a", "b"],
  LSF32: ["a", "b"],
  LSBool: ["a", "b"],
  LSText: ["t", "n"],
  LSData: ["t", "n"],
  LSVoid: ["n", "t"],
  LSPtrOnly: ["t"],
  LSDataOnly: ["a"],
};

/** What the reader schema `reader` sees in `msg`, formatted as the oracle prints it. */
function dynamicRead(reader: string, msg: Message): string {
  const root = readDynamicRoot(msg, loader.resolveStruct(rootSchemaOf(reader)));
  switch (reader) {
    case "NewScalars":
      return newScalars(root);
    case "OldScalars":
      return `{a=${field(root, "a")}}`;
    case "NewPtrs":
      return `{t=${field(root, "t")},u=${field(root, "u")},n=${field(root, "n")}}`;
    case "Text":
    case "Data":
      return field(root, "v");
    case "ListU8":
      return dynList(root.get("v").asList());
    case "LNewScalars":
      return dynList(root.get("v").asList(), (v) => newScalars(v.asStruct()));
    case "LOldScalars":
      return dynList(root.get("v").asList(), (v) => `{a=${field(v.asStruct(), "a")}}`);
    case "LVoid":
      return `n=${root.get("v").asList().size()}`;
    case "LListU8":
      return dynList(root.get("v").asList(), (v) => `[${dynList(v.asList())}]`);
    case "LSListU8":
      return dynList(root.get("v").asList(), (v) => {
        const s = v.asStruct();
        return `{[${dynList(s.get("t").asList())}],${field(s, "n")}}`;
      });
  }
  const names = STRUCT_FIELDS[reader];
  if (names !== undefined) return dynList(root.get("v").asList(), (v) => fields(v.asStruct(), names));
  return dynList(root.get("v").asList());
}

function rootSchemaOf(reader: string): string {
  if (reader === "Text") return "TextAsData";
  if (reader === "Data") return "DataAsText";
  if (reader === "ListU8") return "BytesList";
  return reader;
}

/** The same read through the Ptr list getters, or null when the reader has none. */
function ptrRead(reader: string, msg: Message): string | null {
  const l: Ptr = msg.root().readListPointer(0);
  const n = l.listLen();
  const u = (v: number | bigint) => String(v);
  switch (reader) {
    case "LU8":
      return list(n, (i) => l.listGetU8(i), u);
    case "LU16":
      return list(n, (i) => l.listGetU16(i), u);
    case "LU32":
      return list(n, (i) => l.listGetU32(i), u);
    case "LU64":
      return list(n, (i) => l.listGetU64(i), u);
    case "LF32": {
      const copy = new Float32Array(n);
      l.listCopyF32(copy);
      const bits = new Uint32Array(copy.buffer);
      return list(
        n,
        (i) => {
          const v = l.listGetF32(i);
          if (Number.isNaN(v)) expect(Number.isNaN(copy[i]!)).toBe(true);
          else expect(f32ToBits(v)).toBe(bits[i]!);
          return bits[i]!;
        },
        f32,
      );
    }
    case "LF64": {
      const copy = new Float64Array(n);
      l.listCopyF64(copy);
      const bits = new BigUint64Array(copy.buffer);
      return list(
        n,
        (i) => {
          const v = l.listGetF64(i);
          if (Number.isNaN(v)) expect(Number.isNaN(copy[i]!)).toBe(true);
          else expect(f64ToBits(v)).toBe(bits[i]!);
          return bits[i]!;
        },
        f64,
      );
    }
    case "LBool":
      return list(n, (i) => l.listGetBool(i), (v) => (v ? "1" : "0"));
    case "LText":
      return list(n, (i) => l.listGetText(i), txt);
  }
  return null;
}

/** The oracle escapes a byte outside printable ASCII, a backslash and a bar as \\xHH. */
function escaped(message: string): string {
  let out = "";
  for (const ch of message) {
    const c = ch.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f && ch !== "\\" && ch !== "|") out += ch;
    else out += `\\x${hex(c, 2)}`;
  }
  return out;
}

function outcome(f: () => string): string {
  try {
    return f();
  } catch (e) {
    if (!(e instanceof CapnpError)) throw e;
    return `ERR ${escaped(e.message)}`;
  }
}

const WRITES: Record<string, (l: DynamicListBuilder) => void> = {
  LU8: (l) => l.set(0, 0x5a),
  LU16: (l) => l.set(0, 0x5a5b),
  LU32: (l) => l.set(0, 0x5a5b5c5d),
  LU64: (l) => l.set(0, 0x5a5b5c5d5e5f6061n),
  LF32: (l) => l.set(0, 1.25),
  LF64: (l) => l.set(0, -3.5),
  LBool: (l) => l.set(0, false),
  LVoid: () => {},
  LText: (l) => l.set(0, "zz"),
  LData: (l) => l.set(0, new Uint8Array([9])),
  LListU8: (l) => l.init(0, 1).asList().set(0, 7),
  LSU8: (l) => l.get(0).asStruct().set("a", 0x5a),
  LSU16: (l) => l.get(0).asStruct().set("a", 0x5a5b),
  LSU32: (l) => {
    const s = l.get(0).asStruct();
    s.set("a", 0x5a5b5c5d);
    s.set("t", "zz");
  },
  LSU64: (l) => l.get(0).asStruct().set("a", 0x5a5b5c5d5e5f6061n),
  LSF32: (l) => l.get(0).asStruct().set("a", 1.25),
  LSBool: (l) => l.get(0).asStruct().set("b", false),
  LSText: (l) => {
    const s = l.get(0).asStruct();
    s.set("t", "zz");
    s.set("n", 7);
  },
  LSData: (l) => l.get(0).asStruct().set("t", new Uint8Array([9])),
  LSListU8: (l) => l.get(0).asStruct().init("t", 1).asList().set(0, 7),
  LSVoid: (l) => l.get(0).asStruct().set("n", 7),
  LSPtrOnly: (l) => l.get(0).asStruct().set("t", "zz"),
  LSDataOnly: (l) => l.get(0).asStruct().set("a", 0x5a),
};

/** Opens the list of `bytes` for writing with schema `reader`, sets element 0, and returns the result and the canonical bytes. */
function builderWrite(row: BuilderRow): { result: string; canonical: string } {
  const b = new MessageBuilder();
  const root = upgradeDynamicRoot(b, Message.fromFlat(row.bytes), loader.resolveStruct(row.reader));
  const result = outcome(() => {
    const l = root.get("v").asList();
    WRITES[row.reader]!(l);
    return `n=${l.size()}`;
  });
  return { result, canonical: Buffer.from(canonicalize(Message.fromFlat(b.toFlat()))).toString("hex") };
}

describe("schema evolution matches Cap'n Proto C++ 1.6.1", () => {
  test("the table has every writer and reader", () => {
    expect(rows.length).toBe(497);
  });

  for (const row of rows) {
    test(row.name, () => {
      const msg = Message.fromFlat(row.bytes);
      const dyn = outcome(() => dynamicRead(row.reader, msg));
      expect(`dynamic ${dyn}`).toBe(`dynamic ${row.expected}`);
      const ptr = outcome(() => ptrRead(row.reader, msg) ?? row.expected);
      expect(`ptr ${ptr}`).toBe(`ptr ${row.expected}`);
    });
  }
});

describe("lists opened for writing with another schema match Cap'n Proto C++ 1.6.1", () => {
  test("the table has every writer and reader", () => {
    expect(builderRows.length).toBe(483);
  });

  for (const row of builderRows) {
    test(row.name, () => {
      const { result, canonical } = builderWrite(row);
      expect(`builder ${result}`).toBe(`builder ${row.expected}`);
      expect(canonical).toBe(row.canonical);
    });
  }
});
