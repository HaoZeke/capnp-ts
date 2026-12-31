/**
 * Pointer checks on far pointer fields charge the landing pad to the traversal
 * limit, as Cap'n Proto C++ 1.6.1 `followFars` does: `isNullP` (generated
 * `hasX`), `DynamicStructReader.has` and `getPointerType` on fields `s` and
 * `a` of `Holder` (pointer-kinds.capnp), with `Message.onRecoverable` set
 * ("rec") and without it ("strict").
 *
 * golden/far-pad-161.txt is the output of far-pad-oracle.c++ linked against
 * Cap'n Proto C++ 1.6.1. A SETUP line gives the 2 segments in hex.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DynamicStructReader, Message, PtrKind, SchemaLoader } from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "pointer-kinds.cgr.bin"))));
const Holder = loader.resolveStruct("Holder");
const setups = new Map<string, Uint8Array[]>();
const expected: string[] = [];
for (const line of readFileSync(join(golden, "far-pad-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") {
    setups.set(cols[1]!, [cols[2]!, cols[3]!].map((h) => new Uint8Array(Buffer.from(h, "hex"))));
  } else {
    expected.push(cols.slice(1).join("\t"));
  }
}

function run(kase: string, mode: string, path: string, limit: number): string {
  const recs: string[] = [];
  const msg = Message.fromSegments(setups.get(kase)!, { traversalWords: limit });
  if (mode === "rec") msg.onRecoverable = (e) => recs.push(`REC\t${e.description} @ ${e.location}`);
  let out = "";
  try {
    const root = msg.root("struct");
    for (let i = 0; i < 3; i++) {
      if (path === "has") {
        out += root.isNullP(0) ? "F" : "T";
      } else if (path === "dyn-has") {
        out += new DynamicStructReader(Holder, root).has("s") ? "T" : "F";
      } else {
        const t = new DynamicStructReader(Holder, root).get("a").getPointerType();
        out += t === PtrKind.Struct ? "s" : t === PtrKind.Null ? "n" : "?";
      }
    }
  } catch {
    out += "err";
  }
  return [`${kase}\t${mode}\t${path}\t${limit}\t${out}`, ...recs].join("\t");
}

describe("far pointer checks charge the landing pad like C++ 1.6.1", () => {
  test("has, dynamic has and getPointerType under a traversal limit, strict and recovering", () => {
    expect(expected.length).toBe(72);
    const got = expected.map((line) => {
      const [kase, mode, path, limit] = line.split("\t");
      return run(kase!, mode!, path!, Number(limit));
    });
    expect(got.filter((line, i) => line !== expected[i])).toEqual([]);
  });
});
