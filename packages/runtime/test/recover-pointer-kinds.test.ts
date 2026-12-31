/**
 * Reads of every non-list pointer field of `Holder` (pointer-kinds.capnp)
 * holding every pointer kind, near, behind a far pointer and behind a
 * double-far pointer. "dyn" is `DynamicStructReader.get` and "gen" is the
 * `Ptr` read that generated code makes. With `Message.onRecoverable` set
 * ("dyn", "gen"), a pointer of the wrong kind is reported and the field reads
 * as its default, as C++ does with a kj::ExceptionCallback that records
 * recoverable errors. Without it ("sdyn", "sgen") the read throws.
 *
 * golden/recover-pointer-kinds-161.txt is the output of
 * recover-pointer-kinds-oracle.c++ linked against Cap'n Proto C++ 1.6.1:
 * a SETUP line with each message in hex, then one RESULT line per read,
 * `field<TAB>kind<TAB>op<TAB>OK<TAB>value[<TAB>REC description @ location]...`
 * or `field<TAB>kind<TAB>op<TAB>ERR<TAB>description`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapnpError,
  DynamicStructReader,
  type DynamicValueReader,
  DynamicValueType,
  Message,
  type Ptr,
  SchemaLoader,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const lines = readFileSync(join(golden, "recover-pointer-kinds-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0);
const setups = new Map<string, Uint8Array>();
const expected: string[] = [];
for (const line of lines) {
  const cols = line.split("\t");
  if (cols[0] === "SETUP") setups.set(`${cols[1]}\t${cols[2]}`, new Uint8Array(Buffer.from(cols[3]!, "hex")));
  else expected.push(cols.slice(1).join("\t"));
}

const escape = (s: string) => s.replaceAll("\0", "\\x00");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

function describeStruct(p: Ptr): string {
  return `struct(a=${p.getU64(0)},t=${escape(p.getText(0))})`;
}

function describeValue(v: DynamicValueReader): string {
  switch (v.getType()) {
    case DynamicValueType.STRUCT:
      return describeStruct(v.asStruct().ptr);
    case DynamicValueType.TEXT:
      return `text(${escape(v.asText())})`;
    case DynamicValueType.DATA:
      return `data(${hex(v.asData())})`;
    case DynamicValueType.CAPABILITY:
      return v.asCapability().isNull ? "cap(null)" : "cap";
    case DynamicValueType.ANY_POINTER:
      return "any";
    default:
      return "other";
  }
}

function fallback(name: string): Ptr | null {
  const dval = Holder.getFieldByName(name).defaultValue;
  return dval.which === "struct" && !dval.ptr.isNull ? dval.ptr : null;
}

/** The `Ptr` read that generated code makes for each field. */
function generated(h: Ptr, name: string): string {
  switch (name) {
    case "s":
      return describeStruct(h.readStructPointer(0));
    case "sd":
      return describeStruct(h.readStructPointer(7, fallback("sd")));
    case "t":
      return `text(${escape(h.getText(3))})`;
    case "td":
      return `text(${escape(h.getText(8, "dflt"))})`;
    case "d":
      return `data(${hex(h.getData(4))})`;
    case "dd":
      return `data(${hex(h.getData(9, new Uint8Array([1, 2])))})`;
    case "a":
      h.getAnyPointer(6);
      return "any";
  }
  throw new Error(`no generated read for ${name}`);
}

function run(field: string, kind: string, op: string): string {
  const msg = Message.fromFlat(setups.get(`${field}\t${kind}`)!);
  msg.capSlots = [{}];
  const recs: string[] = [];
  const recover = op === "dyn" || op === "gen";
  if (recover) msg.onRecoverable = (e) => recs.push(`REC ${escape(e.description)} @ ${e.location}`);
  const h = msg.root().readStructPointer(0);
  let out: string;
  try {
    const value =
      op === "dyn" || op === "sdyn"
        ? describeValue(new DynamicStructReader(Holder, h).get(field))
        : generated(h, field);
    out = `OK\t${value}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `${recover ? "THROW" : "ERR"}\t${escape((e as Error).message)}`;
  }
  return [`${field}\t${kind}\t${op}\t${out}`, ...recs].join("\t");
}

describe("pointer fields of the wrong kind with and without onRecoverable", () => {
  test("every read matches C++ 1.6.1", () => {
    const got = expected.map((line) => {
      const [field, kind, op] = line.split("\t");
      return run(field!, kind!, op!);
    });
    const mismatches = got.filter((line, i) => line !== expected[i]);
    expect(mismatches).toEqual([]);
    expect(got.length).toBe(330);
  });

  test("a capability read from a pointer of another kind is broken, not null", async () => {
    const msg = Message.fromFlat(setups.get("i\tstruct")!);
    const recs: string[] = [];
    msg.onRecoverable = (e) => recs.push(e.description);
    const cap = new DynamicStructReader(Holder, msg.root().readStructPointer(0)).get("i").asCapability();
    expect(cap.isNull).toBe(false);
    expect(recs).toHaveLength(1);
    await expect(cap.call("ping")).rejects.toThrow(
      "Calling capability extracted from a non-capability pointer.",
    );
  });
});
