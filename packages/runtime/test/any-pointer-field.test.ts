/**
 * Reads of the AnyPointer field `a` of `Holder` (pointer-kinds.capnp) through
 * `DynamicStructReader.get`, with `Message.onRecoverable` set ("rec") and
 * without it ("strict"). "get" is the field read, "type" is
 * `getPointerType` on its value and "as" reads the target with
 * `asAnyPointer` in strict mode.
 *
 * golden/any-pointer-field-161.txt is the output of
 * any-pointer-field-oracle.c++ linked against Cap'n Proto C++ 1.6.1, where
 * "type" is `AnyPointer::Reader::getPointerType` and "as" is `getAs<Inner>`
 * or `getAs<List<UInt8>>`. A SETUP line gives the segment in hex.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CapnpError, DynamicStructReader, Message, PtrKind, SchemaLoader } from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const setups = new Map<string, Uint8Array>();
const expected: string[] = [];
for (const line of readFileSync(join(golden, "any-pointer-field-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") setups.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
  else expected.push(cols.slice(1).join("\t"));
}

const TYPE_NAME: Record<number, string> = {
  [PtrKind.Null]: "null",
  [PtrKind.Struct]: "struct",
  [PtrKind.List]: "list",
  [PtrKind.Cap]: "cap",
};

function run(kase: string, mode: string, step: string): string {
  const msg = Message.fromSegments([setups.get(kase)!]);
  const recs: string[] = [];
  if (mode === "rec") msg.onRecoverable = (e) => recs.push(`REC\t${e.description} @ ${e.location}`);
  const get = () => new DynamicStructReader(Holder, msg.root()).get("a");
  let out: string;
  try {
    if (step === "get") {
      get();
      out = "OK\tany";
    } else if (step === "type") {
      out = `OK\t${TYPE_NAME[get().getPointerType()]}`;
    } else {
      const v = get();
      const type = v.getPointerType();
      if (type === PtrKind.Struct) out = `OK\tstruct(a=${v.asAnyPointer().getU64(0)})`;
      else if (type === PtrKind.List) out = `OK\tlist(${v.asAnyPointer().listLen()})`;
      else out = "OK\tskip";
    }
  } catch (e) {
    expect(e).toBeInstanceOf(CapnpError);
    out = `ERR\t${(e as Error).message}`;
  }
  return [`${kase}\t${mode}\t${step}\t${out}`, ...recs].join("\t");
}

describe("an AnyPointer field read like C++ 1.6.1", () => {
  test("the get does not follow the pointer, and the target is checked when it is read", () => {
    const got = expected.map((line) => {
      const [kase, mode, step] = line.split("\t");
      return run(kase!, mode!, step!);
    });
    const mismatches = got.filter((line, i) => line !== expected[i]);
    expect(mismatches).toEqual([]);
    expect(got.length).toBe(45);
  });
});
