/**
 * The target of the AnyPointer field `a` of `Holder` (pointer-kinds.capnp)
 * read with `DynamicValueReader.getAs` as each pointer type, with
 * `Message.onRecoverable` set ("rec") and without it ("strict").
 *
 * golden/get-as-161.txt is the output of get-as-oracle.c++ linked against
 * Cap'n Proto C++ 1.6.1, where the read is `AnyPointer::Reader::getAs<T>()`.
 * A SETUP line gives the segment in hex. PTR lines read the target through
 * the generated `Holder::Reader::getA()` under a nesting limit of 64 or 1.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapnpError,
  DynamicStructReader,
  DynamicValueReader,
  ListSchema,
  Message,
  PtrKind,
  SchemaLoader,
  Type,
} from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const Inner = loader.resolveStruct("Inner");
const Iface = Holder.getFieldByName("i").getType().asInterface();
const setups = new Map<string, Uint8Array>();
const expected: string[] = [];
const expectedPtr: string[] = [];
for (const line of readFileSync(join(golden, "get-as-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") setups.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
  else if (cols[0] === "PTR") expectedPtr.push(cols.slice(1).join("\t"));
  else expected.push(cols.slice(1).join("\t"));
}

/** The status and value of a result line, and the number of recorded errors. */
function outcome(line: string): string {
  const cols = line.split("\t");
  const head = cols.slice(0, 4);
  const status = cols[4] === "OK" ? `OK\t${cols[5]}` : "ERR";
  return [...head, status, `rec=${cols.filter((c) => c === "REC").length}`].join("\t");
}

const TARGETS = {
  Inner,
  Text: Type.TEXT,
  Data: Type.DATA,
  "List(UInt32)": ListSchema.of(Type.UINT32),
  "List(Inner)": ListSchema.of(Type.fromStruct(Inner)),
  Iface,
  AnyPointer: Type.ANY_POINTER,
} as const;

const TYPE_NAME: Record<number, string> = {
  [PtrKind.Null]: "null",
  [PtrKind.Struct]: "struct",
  [PtrKind.List]: "list",
  [PtrKind.Cap]: "cap",
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const describeError = (s: string) => s.replaceAll("\0", "\\0");

function summary(target: keyof typeof TARGETS, v: DynamicValueReader): string {
  switch (target) {
    case "Inner":
      return `struct(a=${v.asStruct().get("a").asBigInt()})`;
    case "Text":
      return `text(${hex(v.asTextBytes())})`;
    case "Data":
      return `data(${hex(v.asData())})`;
    case "List(UInt32)":
      return `list(${v.asList().toArray().map((e) => `${e.asNumber()},`).join("")})`;
    case "List(Inner)":
      return `list(${v.asList().toArray().map((e) => `${e.asStruct().get("a").asBigInt()},`).join("")})`;
    case "Iface":
      v.asCapability();
      return "cap";
    case "AnyPointer":
      return `any(${TYPE_NAME[v.getPointerType()]})`;
  }
}

function run(kase: string, mode: string, target: keyof typeof TARGETS): string {
  const msg = Message.fromSegments([setups.get(kase)!]);
  // The oracle reads with an empty capability table.
  msg.capSlots = [];
  const recs: string[] = [];
  if (mode === "rec") {
    msg.onRecoverable = (e) => recs.push(`REC\t${describeError(e.description)} @ ${e.location}`);
  }
  let out: string;
  try {
    const a = new DynamicStructReader(Holder, msg.root()).get("a");
    out = `OK\t${summary(target, a.getAs(TARGETS[target]))}`;
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${describeError((e as Error).message)}`;
  }
  return [`${kase}\t${mode}\t${target}\t${out}`, ...recs].join("\t");
}

describe("DynamicValueReader.getAs like C++ 1.6.1 AnyPointer::Reader::getAs", () => {
  test("every pointer kind read as every pointer type, strict and recovering", () => {
    expect(expected.length).toBe(140);
    const got = expected.map((line) => {
      const [kase, mode, target] = line.split("\t");
      return run(kase!, mode!, target as keyof typeof TARGETS);
    });
    const mismatches = got.filter((line, i) => line !== expected[i]);
    expect(mismatches).toEqual([]);
  });

  test("Ptr.asText reads a resolved AnyPointer like getAs<Text>", () => {
    // `getAnyPointer` checks the bounds of the far-oob target before `asText` sees it.
    const rows = expected.filter((line) => {
      const [kase, , target] = line.split("\t");
      return target === "Text" && kase !== "far-oob";
    });
    expect(rows.length).toBe(18);
    const got = rows.map((line) => {
      const [kase, mode] = line.split("\t");
      const msg = Message.fromSegments([setups.get(kase!)!]);
      const recs: string[] = [];
      if (mode === "rec") {
        msg.onRecoverable = (e) => recs.push(`REC\t${describeError(e.description)} @ ${e.location}`);
      }
      let out: string;
      try {
        out = `OK\ttext(${hex(Buffer.from(msg.root().getAnyPointer(6).asText()))})`;
      } catch (e) {
        expect(e).toBeInstanceOf(CapnpError);
        out = `ERR\t${describeError((e as Error).message)}`;
      }
      return [`${kase}\t${mode}\tText\t${out}`, ...recs].join("\t");
    });
    expect(got.filter((line, i) => line !== rows[i])).toEqual([]);
  });

  test("a raw AnyPointer target read as a struct or as Text recovers like getAs", () => {
    // Status, value and count of recorded errors. Where a struct target past
    // the nesting limit is read as Text, getAnyPointer reports the limit and
    // C++ reports the kind, so the descriptions are not compared.
    expect(expectedPtr.length).toBe(88);
    const got = expectedPtr.map((line) => {
      const [kase, limit, mode, target] = line.split("\t");
      const msg = Message.fromSegments([setups.get(kase!)!], limit === "1" ? { depthLimit: 1 } : {});
      let recs = 0;
      if (mode === "rec") msg.onRecoverable = () => void recs++;
      let out: string;
      try {
        const a = msg.root().getAnyPointer(6);
        if (target === "Text") out = `OK\ttext(${hex(Buffer.from(a.asText()))})`;
        else out = `OK\tstruct(a=${a.getU64(0)},t=${hex(a.getTextBytes(1))})`;
      } catch (e) {
        expect(e).toBeInstanceOf(CapnpError);
        out = "ERR";
      }
      return `${kase}\t${limit}\t${mode}\t${target}\t${out}\trec=${recs}`;
    });
    const want = expectedPtr.map(outcome);
    expect(got.filter((line, i) => line !== want[i])).toEqual([]);
  });

  test("getAs needs an AnyPointer value and a pointer type", () => {
    const msg = Message.fromSegments([setups.get("struct")!]);
    const h = new DynamicStructReader(Holder, msg.root());
    expect(() => h.get("t").getAs(Type.TEXT)).toThrow(CapnpError);
    expect(() => h.get("a").getAs(Type.UINT32)).toThrow(CapnpError);
  });

  test("fromAnyPointer().getAs(Interface) refuses single-far and double-far capabilities", () => {
    const word = (lo: number, hi: number): Uint8Array => {
      const b = new Uint8Array(8);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, lo >>> 0, true);
      dv.setUint32(4, hi >>> 0, true);
      return b;
    };
    const concat = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };
    // Root struct with 0 data words, 1 pointer word; slot 0 is a far or double-far pointer to cap(0).
    const singleFar = [concat(word(0, 1 << 16), word(2, 1)), word(3, 0)];
    const doubleFar = [concat(word(0, 1 << 16), word(4 | 2, 1)), concat(word(2, 2), word(3, 0)), word(0, 0)];
    for (const segs of [singleFar, doubleFar]) {
      const strict = Message.fromSegments(segs);
      strict.capSlots = [{}];
      const strictPtr = strict.root().getAnyPointer(0);
      expect(strictPtr.kind).toBe(PtrKind.Cap);
      expect(strictPtr.isFarCapability).toBe(true);
      expect(() => DynamicValueReader.fromAnyPointer(strictPtr).getAs(Iface)).toThrow(
        "non-capability pointer",
      );

      const rec = Message.fromSegments(segs);
      rec.capSlots = [{}];
      const locs: string[] = [];
      rec.onRecoverable = (e) => locs.push(e.location);
      const client = DynamicValueReader.fromAnyPointer(rec.root().getAnyPointer(0)).getAs(Iface).asCapability();
      expect(client.capIndex).toBeNull();
      expect(client.hook).not.toBeNull();
      expect(locs).toEqual(["capnp/layout.c++:2234"]);
    }
  });
});
