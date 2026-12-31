/**
 * Pointer checks on far pointer fields charge the landing pad to the traversal
 * limit, as Cap'n Proto C++ 1.6.1 `followFars` does: `isNullP` (generated
 * `hasX`), `DynamicStructReader.has` and `getPointerType` on fields `s` and
 * `a` of `Holder` (pointer-kinds.capnp), with `Message.onRecoverable` set
 * ("rec") and without it ("strict").
 *
 * golden/far-pad-161.txt is the output of far-pad-oracle.c++ linked against
 * Cap'n Proto C++ 1.6.1. A SETUP line gives the 2 segments in hex.
 *
 * Recovering copies of far and double-far pointers with
 * `DynamicStructBuilder.set` and `DynamicStruct.setRoot` charge the landing
 * pad once, as C++ `copyPointer` does under `setAs`, `setStruct` and
 * `setRoot`. golden/far-pad-copy-161.txt is the output of
 * far-pad-copy-oracle.c++ linked against Cap'n Proto C++ 1.6.1, which reads
 * the same file as its input.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DynamicStruct,
  DynamicStructReader,
  Message,
  MessageBuilder,
  PtrKind,
  SchemaLoader,
  initDynamicRoot,
  wpMakeCap,
  wpMakeFar,
  wpMakeStruct,
} from "../src/index.ts";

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

  test("recovering dynamic and deep copies charge a far landing pad once", () => {
    const seg = (ws: bigint[]) => {
      const b = new Uint8Array(ws.length * 8);
      const dv = new DataView(b.buffer);
      for (let i = 0; i < ws.length; i++) dv.setBigUint64(i * 8, ws[i]!, true);
      return b;
    };
    // Holder: ptr 6 = a (AnyPointer); 0 data words, 7 pointer words.
    const rootWords = (p6: bigint) => [wpMakeStruct(0, 0, 7), 0n, 0n, 0n, 0n, 0n, 0n, p6];
    const singleFarCap = [seg(rootWords(wpMakeFar(false, 0, 1))), seg([wpMakeCap(0)])];
    const doubleFarCap = [
      seg(rootWords(wpMakeFar(true, 0, 1))),
      seg([wpMakeFar(false, 0, 2), wpMakeCap(0)]),
      seg([0n]),
    ];

    for (const [segs, padWords] of [
      [singleFarCap, 1],
      [doubleFarCap, 2],
    ] as const) {
      for (const depthLimit of [1, 64]) {
        // Exact budget: 2 (root location + root ptr) + 7 (root pwords) + padWords.
        const msg = Message.fromSegments(segs, { traversalWords: 9 + padWords, depthLimit });
        const recs: string[] = [];
        msg.onRecoverable = (e) => recs.push(e.location);
        msg.capSlots = [{ tag: "cap0" }];
        const src = new DynamicStructReader(Holder, msg.root("struct"));
        const mb = new MessageBuilder();
        const dst = initDynamicRoot(mb, Holder);
        dst.set("a", src.get("a"));
        expect(recs).toEqual([]);
        expect(msg.traversalLeft).toBe(0);
        const copied = Message.fromFlat(mb.toFlat()).root("struct").getP(6);
        expect(copied.kind).toBe(PtrKind.Cap);
      }
    }
  });

  test("recovering copies of far and double-far pointers give the C++ 1.6.1 bytes and reports", () => {
    const messages = new Map<string, Uint8Array>();
    const cases: string[][] = [];
    for (const line of readFileSync(join(golden, "far-pad-copy-161.txt"), "utf8").split("\n")) {
      const cols = line.split("\t");
      if (cols[0] === "SETUP") messages.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
      else if (cols[0] === "CASE") cases.push(cols);
    }
    expect(cases.length).toBe(340);
    const wrong = cases.filter((cols) => {
      const [, name, op, rec, nesting, limit, capTable] = cols as [string, string, string, string, string, string, string];
      const reports: string[] = [];
      const msg = Message.fromFlat(messages.get(name)!, {
        traversalWords: Number(limit),
        depthLimit: Number(nesting),
      });
      if (rec === "1") msg.onRecoverable = (e) => reports.push(`${e.location} ${e.description.replace(/[\t\n]/g, " ")}`);
      if (capTable === "1") msg.capSlots = [{ tag: "cap0" }];
      let got: string;
      try {
        const src = new DynamicStructReader(Holder, msg.root("struct"));
        const mb = new MessageBuilder();
        if (op === "root") DynamicStruct.setRoot(mb, src);
        else initDynamicRoot(mb, Holder).set(op, src.get(op));
        got = `OK\t${Buffer.from(mb.toFlat()).toString("hex")}`;
      } catch {
        got = "ERR";
      }
      const expected = cols[7] === "OK" ? cols.slice(7) : ["ERR", ...cols.slice(9)];
      return [got, ...reports].join("\t") !== expected.join("\t");
    });
    expect(wrong.map((cols) => cols.slice(1, 7).join(" "))).toEqual([]);
  });
});
