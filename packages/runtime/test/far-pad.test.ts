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
 * the same file as its input. golden/far-cap-limit-copy-161.txt holds strict
 * copies of a far or double-far capability at the nesting limit from the same
 * oracle. golden/recovered-default-copy-161.txt holds recovering copies of a
 * struct or list reader that recovery turned into the default, through
 * `DynamicStructBuilder.set` (also into an AnyPointer field),
 * `DynamicListBuilder.set` and `getAs`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DynamicStruct,
  DynamicStructReader,
  Message,
  MessageBuilder,
  type Ptr,
  PtrKind,
  type RecoverableReadError,
  SchemaLoader,
  initDynamicRoot,
  wpMakeCap,
  wpMakeFar,
  wpMakeList,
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

/**
 * Run the copies of a golden file in the far-pad-copy-oracle.c++ format. Returns the number of
 * cases and the cases whose verdict, bytes or reports differ from C++.
 */
function copyGolden(file: string): { cases: number; wrong: string[] } {
  const messages = new Map<string, Uint8Array>();
  const cases: string[][] = [];
  for (const line of readFileSync(join(golden, file), "utf8").split("\n")) {
    const cols = line.split("\t");
    if (cols[0] === "SETUP") messages.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
    else if (cols[0] === "CASE") cases.push(cols);
  }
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
      const [dst, from] = op.split("=") as [string, string | undefined];
      if (op === "root") DynamicStruct.setRoot(mb, src);
      else if (from === undefined) initDynamicRoot(mb, Holder).set(op, src.get(op));
      else if (dst === "a") initDynamicRoot(mb, Holder).set("a", src.get(from!));
      else if (from === "a") initDynamicRoot(mb, Holder).set(dst, src.get("a").getAs(Holder.getFieldByName(dst).getType()));
      else {
        const list = src.get(from.slice(0, from.indexOf("["))).asList();
        const index = Number(from.slice(from.indexOf("[") + 1, -1));
        if (!dst.includes("[")) initDynamicRoot(mb, Holder).set(dst, list.get(index));
        else initDynamicRoot(mb, Holder).init(dst.slice(0, dst.indexOf("[")), list.size()).asList().set(index, list.get(index));
      }
      got = `OK\t${Buffer.from(mb.toFlat()).toString("hex")}`;
    } catch {
      got = "ERR";
    }
    const expected = cols[7] === "OK" ? cols.slice(7) : ["ERR", ...cols.slice(9)];
    return [got, ...reports].join("\t") !== expected.join("\t");
  });
  return { cases: cases.length, wrong: wrong.map((cols) => cols.slice(1, 7).join(" ")) };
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
    const { cases, wrong } = copyGolden("far-pad-copy-161.txt");
    expect(cases).toBe(340);
    expect(wrong).toEqual([]);
  });

  test("strict copies of a far or double-far capability at the nesting limit copy it as C++ 1.6.1 does", () => {
    const { cases, wrong } = copyGolden("far-cap-limit-copy-161.txt");
    expect(cases).toBe(20);
    expect(wrong).toEqual([]);
  });
  test("a struct or list reader that recovery turned into the default copies as C++ 1.6.1 setStruct and setList do", () => {
    const { cases, wrong } = copyGolden("recovered-default-copy-161.txt");
    expect(cases).toBe(547);
    expect(wrong).toEqual([]);
  });

  test("a null struct or list field still copies as null, strict and recovering", () => {
    const seg = new Uint8Array(15 * 8);
    new DataView(seg.buffer).setBigUint64(0, wpMakeStruct(0, 0, 14), true);
    for (const onRecoverable of [undefined, () => {}]) {
      const msg = Message.fromSegments([seg]);
      msg.onRecoverable = onRecoverable;
      const src = new DynamicStructReader(Holder, msg.root("struct"));
      const mb = new MessageBuilder();
      const dst = initDynamicRoot(mb, Holder);
      for (const f of ["s", "l", "ls", "ll", "lt"]) dst.set(f, src.get(f));
      const copied = Message.fromFlat(mb.toFlat()).root("struct");
      for (const index of [0, 1, 2, 10, 11]) expect(copied.isNullP(index)).toBe(true);
    }
  });

  test("a recovery handler called during a recovering copy reads as it does outside the copy", () => {
    const seg = (ws: bigint[]) => {
      const b = new Uint8Array(ws.length * 8);
      const dv = new DataView(b.buffer);
      for (let i = 0; i < ws.length; i++) dv.setBigUint64(i * 8, ws[i]!, true);
      return b;
    };
    // Holder: ptr 0 = s, a double-far Inner one level down; ptr 6 = a, a far pointer to a missing segment.
    const segs = [
      seg([wpMakeStruct(0, 0, 7), wpMakeFar(true, 0, 1), 0n, 0n, 0n, 0n, 0n, wpMakeFar(false, 0, 9)]),
      seg([wpMakeFar(false, 0, 2), wpMakeStruct(0, 1, 1)]),
      seg([42n, 0n]),
    ];
    const open = () => {
      const msg = Message.fromSegments(segs, { traversalWords: 1000, depthLimit: 1 });
      return { msg, root: msg.root("struct") };
    };
    const missingSegment = (e: RecoverableReadError) => e.location === "capnp/layout.c++:580";
    // `s` read as a struct at the nesting limit, with the reports and words of that read alone.
    const readS = (msg: Message, root: Ptr) => {
      const recs: string[] = [];
      const handler = msg.onRecoverable;
      msg.onRecoverable = (e) => recs.push(e.location);
      const left = msg.traversalLeft;
      try {
        root.readStructPointer(0);
      } finally {
        msg.onRecoverable = handler;
      }
      return { recs, charged: left - msg.traversalLeft };
    };
    const copyAny = (root: Ptr) =>
      initDynamicRoot(new MessageBuilder(), Holder).set("a", new DynamicStructReader(Holder, root).get("a"));
    const copyRoot = (root: Ptr) => DynamicStruct.setRoot(new MessageBuilder(), new DynamicStructReader(Holder, root));

    // C++ `readStructPointer` checks the nesting limit before `followFars`, so no pad is charged.
    const outside = (() => {
      const { msg, root } = open();
      return readS(msg, root);
    })();
    expect(outside).toEqual({ recs: ["capnp/layout.c++:2186"], charged: 0 });

    for (const copy of [copyAny, copyRoot]) {
      const { msg, root } = open();
      let inside = null as ReturnType<typeof readS> | null;
      msg.onRecoverable = (e) => {
        if (missingSegment(e) && inside === null) inside = readS(msg, root);
      };
      copy(root);
      expect(inside).toEqual(outside);
    }

    // The handler of a second message's copy, started from the first message's handler, reads the first message.
    for (const copy of [copyAny, copyRoot]) {
      const first = open();
      const second = open();
      let inside = null as ReturnType<typeof readS> | null;
      second.msg.onRecoverable = (e) => {
        if (missingSegment(e) && inside === null) inside = readS(first.msg, first.root);
      };
      let started = false;
      first.msg.onRecoverable = (e) => {
        if (missingSegment(e) && !started) {
          started = true;
          copy(second.root);
        }
      };
      copy(first.root);
      expect(inside).toEqual(outside);
    }

    // A handler that throws leaves no copy state behind, for the copy's caller or for an outer handler.
    for (const copy of [copyAny, copyRoot]) {
      const first = open();
      const second = open();
      second.msg.onRecoverable = (e) => {
        if (missingSegment(e)) throw new Error("stop");
      };
      expect(() => copy(second.root)).toThrow("stop");
      expect(readS(second.msg, second.root)).toEqual(outside);
      let inside = null as ReturnType<typeof readS> | null;
      first.msg.onRecoverable = (e) => {
        if (!missingSegment(e) || inside !== null) return;
        expect(() => copy(second.root)).toThrow("stop");
        inside = readS(first.msg, first.root);
      };
      copy(first.root);
      expect(inside).toEqual(outside);
    }
  });

  test("a recovered incompatible inner list copies as an empty list", () => {
    const seg = (ws: bigint[]) => {
      const b = new Uint8Array(ws.length * 8);
      const dv = new DataView(b.buffer);
      for (let i = 0; i < ws.length; i++) dv.setBigUint64(i * 8, ws[i]!, true);
      return b;
    };
    // Holder (0 data, 14 ptrs): ptr 10 = ll (List(List(UInt8))), element 0 is a 0-element List(Pointer) (incompatible).
    const words = [wpMakeStruct(0, 0, 14), ...Array<bigint>(14).fill(0n), wpMakeList(0, 6, 0)];
    words[1 + 10] = wpMakeList(3, 6, 1);
    const msg = Message.fromSegments([seg(words)], { traversalWords: 1000, depthLimit: 64 });
    const reports: string[] = [];
    msg.onRecoverable = (e) => reports.push(e.location);
    const elem0 = new DynamicStructReader(Holder, msg.root("struct")).get("ll").asList().get(0);
    expect(reports).toContain("capnp/layout.c++:2424");
    expect(elem0.asList().size()).toBe(0);

    const out = new MessageBuilder();
    const dst = initDynamicRoot(out, Holder);
    dst.set("l", elem0);
    dst.init("ll", 1).asList().set(0, elem0);
    dst.set("a", elem0);

    const root = Message.fromFlat(out.toFlat()).root("struct");
    expect(root.isNullP(1)).toBe(false);
    expect(root.readListPointer(1).count).toBe(0);
    expect(root.readListPointer(10).listGetPointerElement(0, "list").kind).toBe(PtrKind.List);
    expect(root.isNullP(6)).toBe(false);
    expect(root.readListPointer(6).count).toBe(0);
  });
});
