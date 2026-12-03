/** Rows recorded by a Cap'n Proto 1.4.0 program. */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { writeMessageInFormat } from "../src/cli.ts";
import {
  BuilderPointer,
  ElemSize,
  Message,
  MessageBuilder,
  Orphan,
} from "../src/index.ts";

const STRUCT_BEFORE = "000000000000010000000000010000001111111111111111";
const LIST_BEFORE = "0000000000000100010000000d0000001111111111111111";
const STRUCT_AFTER =
  "0000000000000100040000000100000000000000000000004200000000000000";
const LIST_AFTER =
  "0000000000000100050000000d00000000000000000000004200000000000000";
const STRUCT_FULL =
  "000000000000010002000000010000000000000000000000 | 00000000010000004200000000000000";
const LIST_FULL =
  "000000000000010002000000010000000000000000000000 | 010000000d0000004200000000000000";
const STRUCT_FAR =
  "00000000000001000200000002000000 | 00000000000000000000000000000000 | 00000000010000004200000000000000";
const LIST_FAR =
  "00000000000001000200000002000000 | 00000000000000000000000000000000 | 010000000d0000004200000000000000";
const NULL_AFTER = "000000000000010000000000000000000000000000000000";
const SAME_ADOPT =
  "00000000000002000800000001000000000000000000000000000000000000004200000000000000";

const FAR_U64 =
  "0000000000000300000000000000000002000000010000000000000000000000 | 00000000010000004200000000000000";
const FAR_LIST =
  "000000000000020000000000000000000200000001000000 | 010000001d000000420000000000000043000000000000004400000000000000";
const ZERO_PAD_FAR =
  "0000000000000300000000000000000000000000000000000200000001000000 | 00000000000000000000000000000000";
const FLAT_1024 = "56f3f8e151cc583b6911f0d6891bfdfd2112fad6fcf6c06ae469bb0deeacd1d4";
const FLAT_2000 = "ed5aeae55e9893d17b37ff9884d5de967e12cfa346b9bb2cd64daca2e5c86fc8";
const FLAT_1024_PACKED = "200403111100ff00ff00ff00fd032222";
const FLAT_2000_PACKED = "30d00703111100ff00ff00ff00ff00ff00ff00ff00cd032222";
const DEPTH_INLINE =
  "0000000000000100040000000000010000000000000000000000000000000000";
const DEPTH_FULL =
  "000000000000010002000000010000000000000000000000 | 00000000000001000000000000000000";
const DEPTH_FAR =
  "00000000000001000200000002000000 | 00000000000000000000000000000000 | 00000000000001000000000000000000";

const FOREIGN = "orphan from a different MessageBuilder";
const BAD_CAP = "Message contained invalid capability pointer.";
const NEST =
  "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";

function hex(b: MessageBuilder): string {
  return b.segs
    .map((s) => Buffer.from(s.data.subarray(0, s.words * 8)).toString("hex"))
    .join(" | ");
}

function builder(first: number): MessageBuilder {
  return new MessageBuilder({ firstWords: first, fixedSegmentGrowth: true });
}

function occupied(first: number, kind: "struct" | "list"): {
  b: MessageBuilder;
  root: ReturnType<MessageBuilder["initRoot"]>;
} {
  const b = builder(first);
  const root = b.initRoot(0, 1);
  if (kind === "struct") {
    root.initStruct(0, 1, 0).setU64(0, 0x1111111111111111n);
  } else {
    const p = root.initPrimList(0, ElemSize.EightBytes, 1, 8);
    const data = new Uint8Array(8);
    new DataView(data.buffer).setBigUint64(0, 0x1111111111111111n, true);
    b.segBytes(p.seg).set(data, p.word * 8);
  }
  return { b, root };
}

function srcStruct(): ReturnType<Message["root"]> {
  const s = builder(64);
  s.initRoot(1, 0).setU64(0, 0x42n);
  return Message.fromFlat(s.toFlat()).root();
}

function srcList(): ReturnType<Message["root"]> {
  const s = builder(64);
  const root = s.initRoot(0, 1);
  const p = root.initPrimList(0, ElemSize.EightBytes, 1, 8);
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, 0x42n, true);
  s.segBytes(p.seg).set(data, p.word * 8);
  return Message.fromFlat(s.toFlat()).root().getP(0);
}

function foreignStruct(): Orphan {
  const other = builder(64);
  other.initRoot(1, 0).setU64(0, 0x42n);
  return other.disown(new BuilderPointer(other, 0, 0));
}

function foreignList(): Orphan {
  const other = builder(64);
  const root = other.initRoot(0, 1);
  const p = root.initPrimList(0, ElemSize.EightBytes, 1, 8);
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, 0x42n, true);
  other.segBytes(p.seg).set(data, p.word * 8);
  return root.disown(0);
}

function foreignNull(): Orphan {
  const other = builder(8);
  return other.initRoot(0, 1).disown(0);
}

function badCap(): ReturnType<Message["root"]> {
  const words = new Uint8Array(8);
  words[0] = 0x03;
  return Message.fromSegments([words]).root();
}

function depthChild(): ReturnType<Message["root"]> {
  const s = builder(64);
  s.initRoot(0, 1).initStruct(0, 1, 0).setU64(0, 0x42n);
  return Message.fromFlat(s.toFlat(), { depthLimit: 1 }).root();
}

function farU64(): {
  b: MessageBuilder;
  root: ReturnType<MessageBuilder["initRoot"]>;
} {
  const src = builder(64);
  src.initRoot(1, 0).setU64(0, 0x42n);
  const value = Message.fromFlat(src.toFlat()).root();
  const b = builder(4);
  const root = b.initRoot(0, 3);
  root.setP(0, value);
  return { b, root };
}

function farList(): {
  b: MessageBuilder;
  root: ReturnType<MessageBuilder["initRoot"]>;
} {
  const src = builder(64);
  const srcRoot = src.initRoot(0, 1);
  const p = srcRoot.initPrimList(0, ElemSize.EightBytes, 3, 24);
  const data = new Uint8Array(24);
  const view = new DataView(data.buffer);
  view.setBigUint64(0, 0x42n, true);
  view.setBigUint64(8, 0x43n, true);
  view.setBigUint64(16, 0x44n, true);
  src.segBytes(p.seg).set(data, p.word * 8);
  const value = Message.fromFlat(src.toFlat()).root().getP(0);
  const b = builder(4);
  const root = b.initRoot(0, 2);
  root.setP(0, value);
  return { b, root };
}

describe("adopt and set over an occupied slot", () => {
  const struct = srcStruct();
  const list = srcList();

  test("inline struct and list bytes match before the write", () => {
    expect(hex(occupied(1024, "struct").b)).toBe(STRUCT_BEFORE);
    expect(hex(occupied(1024, "list").b)).toBe(LIST_BEFORE);
    expect(hex(occupied(4, "struct").b)).toBe(STRUCT_BEFORE);
    expect(hex(occupied(4, "list").b)).toBe(LIST_BEFORE);
  });

  test("set from another message over an inline struct or list", () => {
    for (const first of [1024, 4]) {
      const overStruct = occupied(first, "struct");
      overStruct.root.setP(0, struct);
      expect(hex(overStruct.b)).toBe(STRUCT_AFTER);
      const overList = occupied(first, "list");
      overList.root.setP(0, struct);
      expect(hex(overList.b)).toBe(STRUCT_AFTER);

      const listOverStruct = occupied(first, "struct");
      listOverStruct.root.setP(0, list);
      expect(hex(listOverStruct.b)).toBe(LIST_AFTER);
      const listOverList = occupied(first, "list");
      listOverList.root.setP(0, list);
      expect(hex(listOverList.b)).toBe(LIST_AFTER);
    }
  });

  test("set from another message over a full segment lands the pad first", () => {
    const overStruct = occupied(3, "struct");
    overStruct.root.setP(0, struct);
    expect(hex(overStruct.b)).toBe(STRUCT_FULL);
    const overList = occupied(3, "list");
    overList.root.setP(0, struct);
    expect(hex(overList.b)).toBe(STRUCT_FULL);

    const listOverStruct = occupied(3, "struct");
    listOverStruct.root.setP(0, list);
    expect(hex(listOverStruct.b)).toBe(LIST_FULL);
    const listOverList = occupied(3, "list");
    listOverList.root.setP(0, list);
    expect(hex(listOverList.b)).toBe(LIST_FULL);
  });

  test("set from another message over a far pointer", () => {
    const overStruct = occupied(2, "struct");
    overStruct.root.setP(0, struct);
    expect(hex(overStruct.b)).toBe(STRUCT_FAR);
    const overList = occupied(2, "list");
    overList.root.setP(0, struct);
    expect(hex(overList.b)).toBe(STRUCT_FAR);

    const listOverStruct = occupied(2, "struct");
    listOverStruct.root.setP(0, list);
    expect(hex(listOverStruct.b)).toBe(LIST_FAR);
    const listOverList = occupied(2, "list");
    listOverList.root.setP(0, list);
    expect(hex(listOverList.b)).toBe(LIST_FAR);
  });

  test("adopting an orphan from another message leaves the slot intact", () => {
    const makers = [foreignStruct, foreignList, foreignNull];
    for (const kind of ["struct", "list"] as const) {
      for (const first of [1024, 4, 3, 2]) {
        for (const make of makers) {
          const { b, root } = occupied(first, kind);
          const before = hex(b);
          expect(() => root.adopt(0, make())).toThrow(FOREIGN);
          expect(hex(b)).toBe(before);
        }
      }
    }
  });

  test("a null orphan with no builder zeros the occupied object", () => {
    for (const kind of ["struct", "list"] as const) {
      const { b, root } = occupied(1024, kind);
      root.adopt(0, Orphan.null());
      expect(hex(b)).toBe(NULL_AFTER);
    }
  });

  test("same-message adopt over an occupied struct zeros the old body", () => {
    const b = builder(64);
    const root = b.initRoot(0, 2);
    root.initStruct(0, 1, 0).setU64(0, 0x1111111111111111n);
    root.initStruct(1, 1, 0).setU64(0, 0x42n);
    root.adopt(0, root.disown(1));
    expect(hex(b)).toBe(SAME_ADOPT);
  });

  test("a throwing set leaves a struct, list, or far slot unchanged", () => {
    const cap = badCap();
    for (const kind of ["struct", "list"] as const) {
      for (const first of [1024, 4, 3, 2]) {
        const capped = occupied(first, kind);
        const beforeCap = hex(capped.b);
        expect(() => capped.root.setP(0, cap)).toThrow(BAD_CAP);
        expect(hex(capped.b)).toBe(beforeCap);
      }
    }
  });

  test("a depth-1 child copy writes the parent and then throws", () => {
    const nested = depthChild();
    const after = { 1024: DEPTH_INLINE, 4: DEPTH_INLINE, 3: DEPTH_FULL, 2: DEPTH_FAR };
    for (const kind of ["struct", "list"] as const) {
      for (const first of [1024, 4, 3, 2] as const) {
        const slot = occupied(first, kind);
        expect(() => slot.root.setP(0, nested)).toThrow(NEST);
        expect(hex(slot.b)).toBe(after[first]);
      }
    }
  });

  test("adopting a far struct copies the far word and does not allocate", () => {
    const { b, root } = farU64();
    const caps = b.segs.map((s) => s.cap);
    const words = b.segs.map((s) => s.words);
    root.adopt(1, root.disown(0));
    expect(b.segs.map((s) => s.cap)).toEqual(caps);
    expect(b.segs.map((s) => s.words)).toEqual(words);
    expect(b.segmentCount).toBe(2);
    expect(b.loadW(0, 2)).toBe(0x0000000100000002n);
    expect(hex(b)).toBe(FAR_U64);
  });

  test("adopting a far list copies the far word and does not allocate", () => {
    const { b, root } = farList();
    const caps = b.segs.map((s) => s.cap);
    const words = b.segs.map((s) => s.words);
    root.adopt(1, root.disown(0));
    expect(b.segs.map((s) => s.cap)).toEqual(caps);
    expect(b.segs.map((s) => s.words)).toEqual(words);
    expect(b.segmentCount).toBe(2);
    expect(b.loadW(0, 2)).toBe(0x0000000100000002n);
    expect(hex(b)).toBe(FAR_LIST);
  });

  test("a 40-word set with 40 words free opens a segment for the pad and object", () => {
    // Cap'n Proto 1.4.0 MallocMessageBuilder(100, FIXED_SIZE). The root is
    // 0 data words and 2 pointers. Pointer 0 is a 97-word struct, which fills
    // the first segment. Setting pointer 1 to a 59-word struct leaves the
    // second segment with 60 used words and 40 free. Setting pointer 0 to a
    // 40-word struct then needs 41 words, so 1.4.0 opens a third segment.
    const paint = (sb: ReturnType<MessageBuilder["initRoot"]>, n: number, base: bigint) => {
      for (let i = 0; i < n; i++) sb.setU64(i * 8, base + BigInt(i));
    };
    const reader = (n: number, base: bigint) => {
      const s = new MessageBuilder({ firstWords: 64, fixedSegmentGrowth: true });
      paint(s.initRoot(n, 0), n, base);
      return Message.fromFlat(s.toFlat()).root();
    };
    const b = new MessageBuilder({ firstWords: 100, fixedSegmentGrowth: true });
    const root = b.initRoot(0, 2);
    paint(root.initStruct(0, 97, 0), 97, 0x9700000000000000n);
    root.setP(1, reader(59, 0x5900000000000000n));
    root.setP(0, reader(40, 0x4000000000000000n));
    expect(b.segs.map((s) => s.cap)).toEqual([100, 100, 100]);
    expect(b.segs.map((s) => s.words)).toEqual([100, 60, 41]);
    expect(hex(b)).toBe(
      "0000000000000200020000000200000002000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000 | 000000003b00000000000000000000590100000000000059020000000000005903000000000000590400000000000059050000000000005906000000000000590700000000000059080000000000005909000000000000590a000000000000590b000000000000590c000000000000590d000000000000590e000000000000590f0000000000005910000000000000591100000000000059120000000000005913000000000000591400000000000059150000000000005916000000000000591700000000000059180000000000005919000000000000591a000000000000591b000000000000591c000000000000591d000000000000591e000000000000591f0000000000005920000000000000592100000000000059220000000000005923000000000000592400000000000059250000000000005926000000000000592700000000000059280000000000005929000000000000592a000000000000592b000000000000592c000000000000592d000000000000592e000000000000592f0000000000005930000000000000593100000000000059320000000000005933000000000000593400000000000059350000000000005936000000000000593700000000000059380000000000005939000000000000593a00000000000059 | 000000002800000000000000000000400100000000000040020000000000004003000000000000400400000000000040050000000000004006000000000000400700000000000040080000000000004009000000000000400a000000000000400b000000000000400c000000000000400d000000000000400e000000000000400f0000000000004010000000000000401100000000000040120000000000004013000000000000401400000000000040150000000000004016000000000000401700000000000040180000000000004019000000000000401a000000000000401b000000000000401c000000000000401d000000000000401e000000000000401f0000000000004020000000000000402100000000000040220000000000004023000000000000402400000000000040250000000000004026000000000000402700000000000040",
    );
  });

  test("adopting a far pointer keeps the word when its landing pad is zero", () => {
    const src = builder(64);
    src.initRoot(1, 0).setU64(0, 0x42n);
    const b = builder(4);
    const root = b.initRoot(0, 3);
    root.setP(0, Message.fromFlat(src.toFlat()).root());
    b.storeW(0, 2, b.loadW(0, 1));
    root.clearPointer(0);
    expect(b.segs.map((s) => s.cap)).toEqual([4, 4]);
    expect(b.segs.map((s) => s.words)).toEqual([4, 2]);
    expect(b.loadW(0, 2)).toBe(0x0000000100000002n);
    root.adopt(2, root.disown(1));
    expect(b.segs.map((s) => s.cap)).toEqual([4, 4]);
    expect(b.segs.map((s) => s.words)).toEqual([4, 2]);
    expect(b.loadW(0, 3)).toBe(0x0000000100000002n);
    expect(hex(b)).toBe(ZERO_PAD_FAR);
  });

  test("a null orphan from a dropped message stays foreign", () => {
    const held = (() => {
      const src = new MessageBuilder({ firstWords: 64, fixedSegmentGrowth: true });
      return { ref: new WeakRef(src), orphan: src.initRoot(0, 1).disown(0) };
    })();
    Bun.gc(true);
    expect(held.ref.deref()).toBeUndefined();
    const slot = occupied(1024, "struct");
    const before = hex(slot.b);
    expect(() => slot.root.adopt(0, held.orphan)).toThrow(FOREIGN);
    expect(hex(slot.b)).toBe(before);
  });

  test("flat and flat-packed keep a wide struct in one segment", () => {
    const rows = [
      {
        n: 1024,
        sha: FLAT_1024,
        packed: FLAT_1024_PACKED,
        head: "00000000000400001111000000000000",
      },
      {
        n: 2000,
        sha: FLAT_2000,
        packed: FLAT_2000_PACKED,
        head: "00000000d00700001111000000000000",
      },
    ];
    for (const row of rows) {
      const src = new MessageBuilder();
      const body = src.initRoot(row.n, 0);
      body.setU64(0, 0x1111n);
      body.setU64((row.n - 1) * 8, 0x2222n);
      const msg = Message.fromFlat(src.toFlat());
      expect(msg.segmentCount).toBe(2);
      const flat = writeMessageInFormat(msg, "flat");
      const packed = writeMessageInFormat(msg, "flat-packed");
      expect(flat.length).toBe((row.n + 1) * 8);
      expect(Buffer.from(flat.subarray(0, 16)).toString("hex")).toBe(row.head);
      expect(Buffer.from(flat.subarray(flat.length - 8)).toString("hex")).toBe(
        "2222000000000000",
      );
      expect(createHash("sha256").update(flat).digest("hex")).toBe(row.sha);
      expect(Buffer.from(packed).toString("hex")).toBe(row.packed);
    }
  });
});
