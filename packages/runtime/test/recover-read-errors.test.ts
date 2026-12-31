/**
 * Reads of the struct, Text, Data and Interface fields of `Holder`
 * (pointer-kinds.capnp) whose pointer fails a check other than its kind:
 * a far pointer to an unknown segment or past the segment end, a double-far
 * pad that names an unknown segment or is not far, an object past the
 * segment end, the traversal limit, the nesting limit and a capability index
 * that the capability table does not hold, and a capability behind a far or
 * double-far pointer. "dyn" is `DynamicStructReader.get` and "gen" is the
 * `Ptr` read that generated code makes. With `Message.onRecoverable` set
 * ("dyn", "gen") each error is reported with the C++ text and location and
 * the field reads as C++ reads it. Without it ("sdyn", "sgen") the read
 * throws the C++ text.
 *
 * golden/recover-read-errors-161.txt is the output of
 * recover-read-errors-oracle.c++ linked against Cap'n Proto C++ 1.6.1. A
 * SETUP line gives the segment in hex, the traversal limit, the nesting limit
 * and the size of the capability table. A PROBE line gives the least
 * traversal limit at which the recovering read reports what it reports
 * without a limit and a 1 word list read after it still succeeds, so the
 * words a recovering read charges match C++.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
const hasCapnp = spawnSync("capnp", ["--version"]).status === 0;
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");

interface Setup {
  segment: Uint8Array;
  traversal: number;
  nesting: number;
  capTable: number;
}

const setups = new Map<string, Setup>();
const results: string[] = [];
const probes: string[] = [];
for (const line of readFileSync(join(golden, "recover-read-errors-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") {
    setups.set(`${cols[1]}\t${cols[2]}`, {
      segment: new Uint8Array(Buffer.from(cols[3]!, "hex")),
      traversal: Number(cols[4]),
      nesting: Number(cols[5]),
      capTable: Number(cols[6]),
    });
  } else if (cols[0] === "RESULT") {
    results.push(cols.slice(1).join("\t"));
  } else {
    probes.push(cols.slice(1).join("\t"));
  }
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
    default:
      return "other";
  }
}

function fallback(name: string): Ptr | null {
  const dval = Holder.getFieldByName(name).defaultValue;
  return dval.which === "struct" && !dval.ptr.isNull ? dval.ptr : null;
}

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
  }
  throw new Error(`no generated read for ${name}`);
}

interface Run {
  out: string;
  recs: string[];
  probeOk: boolean;
}

function run(field: string, kase: string, op: string, traversal: number, probe: boolean): Run {
  const setup = setups.get(`${field}\t${kase}`)!;
  const msg = Message.fromSegments([setup.segment], {
    traversalWords: traversal,
    depthLimit: setup.nesting,
  });
  msg.capSlots = setup.capTable > 0 ? [{}] : null;
  const recs: string[] = [];
  const recover = op === "dyn" || op === "gen";
  if (recover) msg.onRecoverable = (e) => recs.push(`REC ${escape(e.description)} @ ${e.location}`);
  let out: string;
  let probeOk = false;
  try {
    const h = msg.root().readStructPointer(0);
    const value =
      op === "dyn" || op === "sdyn"
        ? describeValue(new DynamicStructReader(Holder, h).get(field))
        : generated(h, field);
    out = `OK\t${value}`;
    if (probe) {
      const before = recs.length;
      const l = h.readListPointer(1);
      probeOk = recs.length === before && l.listLen() === 8 && l.msg.segs[l.seg]!.data[l.word * 8] === 0x70;
    }
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `${recover ? "THROW" : "ERR"}\t${escape((e as Error).message)}`;
  }
  return { out: [out, ...recs].join("\t"), recs, probeOk };
}

describe("recoverable errors on struct, Text, Data and Interface fields", () => {
  const got = results.map((line) => {
    const [field, kase, op] = line.split("\t");
    const setup = setups.get(`${field}\t${kase}`)!;
    return `${field}\t${kase}\t${op}\t${run(field!, kase!, op!, setup.traversal, false).out}`;
  });
  const recovering = (line: string) => /^\S+\t\S+\t(dyn|gen)\t/.test(line);

  test("every recovering read matches C++ 1.6.1", () => {
    const mismatches = got.filter((line, i) => recovering(line) && line !== results[i]);
    expect(mismatches).toEqual([]);
    expect(got.filter(recovering).length).toBe(184);
  });

  // A strict Interface read of a message with no cap table returns the
  // index, where C++ throws, because readers of `fromFlat` messages use it.
  test("strict reads match C++ 1.6.1 except a capability with no cap table", () => {
    const mismatches = got
      .filter((line, i) => !recovering(line) && line !== results[i])
      .map((line) => line.split("\t").slice(0, 5).join(" "));
    expect(mismatches).toEqual(["i cap-notable sdyn OK cap"]);
    expect(got.length).toBe(368);
  });

  test("a strict Interface read checks the pointer word and the cap table", () => {
    const read = (kase: string, slots: unknown[] | null) => {
      const msg = Message.fromSegments([setups.get(`i\t${kase}`)!.segment]);
      msg.capSlots = slots;
      return () => new DynamicStructReader(Holder, msg.root().readStructPointer(0)).get("i");
    };
    const notCap = "Schema mismatch: Message contains non-capability pointer where capability pointer was expected.";
    expect(read("far-cap", [{}])).toThrow(notCap);
    expect(read("dfar-cap", [{}])).toThrow(notCap);
    expect(read("cap-index", [{}])).toThrow("Message contains invalid capability pointer.");
    expect(read("valid", [null])).toThrow("Message contains invalid capability pointer.");
    expect(read("valid", [{}])().asCapability().getCapIndex()).toBe(0);
    expect(read("valid", null)().asCapability().getCapIndex()).toBe(0);
  });

  test("a recovering read charges the traversal limit as C++ does", () => {
    const got = probes.map((line) => {
      const [field, kase, op] = line.split("\t");
      const setup = setups.get(`${field}\t${kase}`)!;
      const want = run(field!, kase!, op!, setup.traversal, false).recs;
      let least = 0;
      for (; least < 256; least++) {
        const r = run(field!, kase!, op!, least, true);
        if (r.probeOk && r.recs.join("\n") === want.join("\n")) break;
      }
      return `${field}\t${kase}\t${op}\t${least}`;
    });
    expect(got.filter((line, i) => line !== probes[i])).toEqual([]);
    expect(got.length).toBe(132);
  });

  test("a capability index past the table reads as a broken capability", async () => {
    const setup = setups.get("i\tcap-index")!;
    const msg = Message.fromSegments([setup.segment]);
    msg.capSlots = [{}];
    const recs: string[] = [];
    msg.onRecoverable = (e) => recs.push(e.description);
    const cap = new DynamicStructReader(Holder, msg.root().readStructPointer(0)).get("i").asCapability();
    expect(cap.isNull).toBe(false);
    expect(recs).toEqual(["Message contains invalid capability pointer."]);
    await expect(cap.call("ping")).rejects.toThrow("Calling invalid capability pointer.");
  });

  test.skipIf(!hasCapnp)("capnp-ts decode prints an out-of-bounds field like capnp decode", () => {
    const args = ["decode", join(import.meta.dir, "pointer-kinds.capnp"), "Root"];
    for (const field of ["s", "t", "d", "sd", "td", "dd"]) {
      for (const kase of ["body-oob", "far-body-oob"]) {
        const segment = setups.get(`${field}\t${kase}`)!.segment;
        const flat = new Uint8Array(8 + segment.length);
        new DataView(flat.buffer).setUint32(4, segment.length / 8, true);
        flat.set(segment, 8);
        const cli = spawnSync("capnp", args, { input: flat, encoding: "utf8" });
        const ts = spawnSync(
          process.execPath,
          [join(import.meta.dir, "..", "bin", "capnp-ts.mjs"), ...args],
          { input: flat, encoding: "utf8" },
        );
        expect(`${field} ${kase}\n${ts.stdout}${ts.stderr}${ts.status}`).toBe(
          `${field} ${kase}\n${cli.stdout}${cli.stderr}${cli.status}`,
        );
      }
    }
  });
});
