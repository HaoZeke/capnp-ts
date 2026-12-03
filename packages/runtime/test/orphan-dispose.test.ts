import { describe, expect, test } from "bun:test";
import {
  BuilderPointer,
  CapnpError,
  Message,
  MessageBuilder,
  Orphan,
  PtrKind,
} from "../src/index.ts";

/**
 * Segment images from Cap'n Proto 1.4.0. pre is the message before disown.
 * post is the message after the orphan is destroyed. The root data word stays.
 */
const CASES: {
  name: string;
  seg: number;
  word: number;
  pre: string[];
  post: string[];
  throws?: string;
  /** Hex word written at the disown slot after disown. */
  slot?: string;
  /** Segments created after disown and before dispose. */
  grow?: string[];
}[] = [
  {
    name: "struct",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001004444333322221111000000000200000011111111111111112222222222222222",
    ],
    post: [
      "00000000010001004444333322221111000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "list-void",
    seg: 0,
    word: 2,
    pre: ["00000000010001005045454b5045454b0100000028000000"],
    post: ["00000000010001005045454b5045454b0000000000000000"],
  },
  {
    name: "list-bit",
    seg: 0,
    word: 2,
    pre: ["00000000010001005045454b5045454b01000000510000005501000000000000"],
    post: ["00000000010001005045454b5045454b00000000000000000000000000000000"],
  },
  {
    name: "list-byte",
    seg: 0,
    word: 2,
    pre: ["00000000010001005045454b5045454b010000002a0000001122334455000000"],
    post: ["00000000010001005045454b5045454b00000000000000000000000000000000"],
  },
  {
    name: "list-two-bytes",
    seg: 0,
    word: 2,
    pre: ["00000000010001005045454b5045454b010000001b0000001111222233330000"],
    post: ["00000000010001005045454b5045454b00000000000000000000000000000000"],
  },
  {
    name: "list-four-bytes",
    seg: 0,
    word: 2,
    pre: ["00000000010001005045454b5045454b01000000140000001111111122222222"],
    post: ["00000000010001005045454b5045454b00000000000000000000000000000000"],
  },
  {
    name: "list-eight-bytes",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001005045454b5045454b010000001500000011111111111111112222222222222222",
    ],
    post: [
      "00000000010001005045454b5045454b000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "list-pointer",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001005045454b5045454b0100000016000000050000004a000000090000004a0000007365637265742d6100000000000000007365637265742d620000000000000000",
    ],
    post: [
      "00000000010001005045454b5045454b0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "composite",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001005045454b5045454b01000000270000000800000001000100aaaaaaaaaaaaaaaa090000003a000000bbbbbbbbbbbbbbbb05000000320000006e657374656400006368696c64000000",
    ],
    post: [
      "00000000010001005045454b5045454b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "struct-pointers",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001005045454b5045454b0000000001000200efcdab89674523010400000001000000050000003a0000000df00df00df00df068696464656e0000",
    ],
    post: [
      "00000000010001005045454b5045454b000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "far",
    seg: 0,
    word: 2,
    pre: [
      "00000000010001005045454b5045454b0200000001000000",
      "000000000200000011111111111111112222222222222222",
    ],
    post: [
      "00000000010001005045454b5045454b0000000000000000",
      "000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "far-double",
    seg: 1,
    word: 1,
    pre: [
      "00000000010002005045454b5045454b0000000000000000020000000100000011111111111111112222222222222222",
      "0000000000000100160000000100000022000000000000000000000002000000",
    ],
    post: [
      "00000000010002005045454b5045454b0000000000000000020000000100000000000000000000000000000000000000",
      "0000000000000100000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "list-upgrade",
    seg: 0,
    word: 1,
    pre: [
      "0000000000000200090000001700000000000000000000000000000000000000080000000100000011111111000000002222222200000000",
    ],
    post: [
      "0000000000000200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "adopt-disown",
    seg: 0,
    word: 3,
    pre: [
      "00000000010002005045454b5045454b000000000000000000000000010000001111111111111111",
    ],
    post: [
      "00000000010002005045454b5045454b000000000000000000000000000000000000000000000000",
    ],
  },
  {
    name: "far-missing-length",
    seg: 0,
    word: 0,
    throws: "invalid segment id",
    pre: [
      "0000000001000200000000000000000002000000010000001111111111111111",
    ],
    post: [
      "0000000000000000000000000000000002000000010000001111111111111111",
    ],
  },
  {
    name: "far-missing-length-plus",
    seg: 0,
    word: 0,
    throws: "invalid segment id",
    pre: [
      "0000000001000200000000000000000002000000020000001111111111111111",
    ],
    post: [
      "0000000000000000000000000000000002000000020000001111111111111111",
    ],
  },
  {
    name: "far-id-ffffffff",
    seg: 0,
    word: 0,
    throws: "invalid segment id; id.value = 4294967295",
    pre: [
      "0000000001000200000000000000000002000000ffffffff1111111111111111",
    ],
    post: [
      "0000000000000000000000000000000002000000ffffffff1111111111111111",
    ],
  },
  {
    name: "far-id-80000000",
    seg: 0,
    word: 0,
    throws: "invalid segment id; id.value = 2147483648",
    pre: [
      "0000000001000200000000000000000002000000000000801111111111111111",
    ],
    post: [
      "0000000000000000000000000000000002000000000000801111111111111111",
    ],
  },
  {
    name: "far-id-7fffffff",
    seg: 0,
    word: 0,
    throws: "invalid segment id; id.value = 2147483647",
    pre: [
      "0000000001000200000000000000000002000000ffffff7f1111111111111111",
    ],
    post: [
      "0000000000000000000000000000000002000000ffffff7f1111111111111111",
    ],
  },
  {
    name: "far-segment-after-disown",
    seg: 0,
    word: 0,
    slot: "0200000001000000",
    grow: [
      "00000000010000002222222222222222abababababababab0000000000000000",
    ],
    pre: ["000000000100010011111111111111110200000001000000"],
    post: [
      "020000000100000000000000000000000000000000000000",
      "00000000000000000000000000000000abababababababab0000000000000000",
    ],
  },
];

function hexBytes(hex: string): Uint8Array {
  if (hex.length % 16 !== 0) throw new Error("segment hex is not word aligned");
  const data = new Uint8Array(hex.length / 2);
  for (let i = 0; i < data.length; i++) {
    data[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return data;
}

function hexWord(hex: string): bigint {
  const data = hexBytes(hex);
  let v = 0n;
  for (let i = 0; i < data.length; i++) v |= BigInt(data[i]!) << BigInt(8 * i);
  return v;
}

function pushHex(b: MessageBuilder, hex: string): void {
  const data = hexBytes(hex);
  const words = data.length / 8;
  b.segs.push({ data, words, cap: words });
}

function plant(hexes: readonly string[]): MessageBuilder {
  const b = new MessageBuilder({ firstWords: 1 });
  b.segs.length = 0;
  for (const hex of hexes) pushHex(b, hex);
  return b;
}

function segHex(b: MessageBuilder): string[] {
  const out: string[] = [];
  for (let i = 0; i < b.segmentCount; i++) {
    const bytes = b.segmentData(i);
    let hex = "";
    for (let j = 0; j < bytes.length; j++) {
      hex += bytes[j]!.toString(16).padStart(2, "0");
    }
    out.push(hex);
  }
  return out;
}

describe("Orphan.dispose", () => {
  for (const row of CASES) {
    test(
      row.throws
        ? `${row.name} throws like Cap'n Proto 1.4.0 and keeps the other bytes`
        : `${row.name} matches Cap'n Proto 1.4.0 after the drop`,
      () => {
        const b = plant(row.pre);
        const orphan = b.disown(new BuilderPointer(b, row.seg, row.word));
        if (row.slot) b.storeW(row.seg, row.word, hexWord(row.slot));
        if (row.grow) for (const hex of row.grow) pushHex(b, hex);
        if (row.throws) {
          expect(() => orphan.dispose()).toThrow(row.throws);
          expect(orphan.isAlive).toBe(true);
        } else orphan.dispose();
        expect(segHex(b)).toEqual(row.post);
      },
    );
  }

  test("a second dispose does nothing and adopt or get throws", () => {
    const row = CASES[0]!;
    const b = plant(row.pre);
    const orphan = b.disown(new BuilderPointer(b, row.seg, row.word));
    orphan.dispose();
    orphan.dispose();
    expect(segHex(b)).toEqual(row.post);
    expect(orphan.isAlive).toBe(false);
    expect(orphan.isNull).toBe(true);
    expect(() => orphan.builder).toThrow(CapnpError);
    expect(() => orphan.kind).toThrow(/orphan was disposed/);
    expect(() => orphan.seg).toThrow(/orphan was disposed/);
    expect(() => orphan.word).toThrow(/orphan was disposed/);
    expect(() => orphan.dwords).toThrow(/orphan was disposed/);
    expect(() => orphan.pwords).toThrow(/orphan was disposed/);
    expect(() => orphan.esize).toThrow(/orphan was disposed/);
    expect(() => orphan.count).toThrow(/orphan was disposed/);
    expect(() => orphan.farWord).toThrow(/orphan was disposed/);
    expect(() => b.adopt(new BuilderPointer(b, row.seg, row.word), orphan)).toThrow(
      /orphan was disposed/,
    );
    expect(segHex(b)).toEqual(row.post);
  });

  test("dispose leaves a reused pointer slot in place", () => {
    const row = CASES.find((c) => c.name === "far")!;
    const b = plant(row.pre);
    const orphan = b.disown(new BuilderPointer(b, 0, 2));
    b.storeW(0, 2, 0xabcdef0123456789n);
    orphan.dispose();
    expect(b.loadW(0, 2)).toBe(0xabcdef0123456789n);
    expect(b.loadW(0, 1)).toBe(0x4b4545504b454550n);
    expect(segHex(b)[1]).toBe(row.post[1]);
  });

  test("dispose after adopt leaves the adopted object", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    root.initStruct(0, 1, 0).setU64(0, 0x1111111111111111n);
    root.setText(1, "KEEP");
    const orphan = root.disown(0);
    root.adopt(0, orphan);
    orphan.dispose();
    const msg = Message.fromFlat(b.toFlat());
    expect(msg.root().getP(0).getU64(0)).toBe(0x1111111111111111n);
    expect(msg.root().getText(1)).toBe("KEEP");
    expect(() => root.adopt(1, orphan)).toThrow(/already adopted/);
  });

  test("dispose after adopt keeps the body segment", () => {
    const row = CASES.find((c) => c.name === "far")!;
    const b = plant(row.pre);
    const before = segHex(b);
    const orphan = b.disown(new BuilderPointer(b, 0, 2));
    b.adopt(new BuilderPointer(b, 0, 2), orphan);
    orphan.dispose();
    expect([orphan.builder, orphan.kind, orphan.seg, orphan.wasDisposed, segHex(b)]).toEqual([
      null,
      PtrKind.Null,
      1,
      false,
      before,
    ]);
  });

  test("a throwing dispose keeps isNull false and repeats the error", () => {
    const row = CASES.find((c) => c.name === "far-id-ffffffff")!;
    const b = plant(row.pre);
    const orphan = b.disown(new BuilderPointer(b, row.seg, row.word));
    const thrown: string[] = [];
    for (let i = 0; i < 2; i++) {
      try {
        orphan.dispose();
      } catch (e) {
        thrown.push(e instanceof Error ? e.message : "");
      }
    }
    expect([orphan.isNull, thrown[0], thrown[1]]).toEqual([false, row.throws, row.throws]);
  });

  test("dispose drops a capability", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    const index = b.injectCap({ n: 7 });
    root.adopt(0, Orphan.cap(b, index));
    const orphan = root.disown(0);
    expect(orphan.kind).toBe(PtrKind.Cap);
    orphan.dispose();
    expect(b.capSlots[index]).toBeNull();
    orphan.dispose();
    expect(b.capSlots[index]).toBeNull();
  });

  test("dispose allocates no per-call buffer", () => {
    const n = 20000;
    const b = new MessageBuilder();
    const root = b.initRoot(0, n);
    const orphans = [];
    for (let i = 0; i < n; i++) {
      root.initStruct(i, 1, 0).setU64(0, 1n);
      orphans.push(root.disown(i));
    }
    const segs = b.segs.length;
    let bytes = 0;
    for (const s of b.segs) bytes += s.data.byteLength;
    Bun.gc(true);
    const before = process.memoryUsage().heapUsed;
    for (const orphan of orphans) orphan.dispose();
    const after = process.memoryUsage().heapUsed;
    let afterBytes = 0;
    for (const s of b.segs) afterBytes += s.data.byteLength;
    expect(b.segs.length).toBe(segs);
    expect(afterBytes).toBe(bytes);
    expect(after - before).toBeLessThan(65536);
  });

  test("disposing a null orphan twice throws on later use", () => {
    const orphan = Orphan.null();
    orphan.dispose();
    orphan.dispose();
    expect(orphan.isNull).toBe(true);
    expect(orphan.isAlive).toBe(false);
    expect(() => orphan.builder).toThrow(/orphan was disposed/);
  });
});
