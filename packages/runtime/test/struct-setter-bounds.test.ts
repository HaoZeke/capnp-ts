import { describe, expect, test } from "bun:test";
import { structDataPlace } from "../src/kinds.ts";
import {
  CapnpError,
  Message,
  MessageBuilder,
  Ptr,
  StructBuilder,
} from "../src/index.ts";

/**
 * Segment images are the bytes Cap'n Proto 1.4.0 produced for a root with
 * 1 data word and 1 pointer word, followed by a 1-word object 0xaabbccdd.
 * An in-range store matches the image from that run. A store that does not
 * fit leaves this image unchanged, and a read returns the default.
 */
const BASE =
  "000000000100010000000000000000000000000001000000ddccbbaa00000000";

const AFTER = {
  bool63: "000000000100010000000000000000800000000001000000ddccbbaa00000000",
  u8: "000000000100010000000000000000a50000000001000000ddccbbaa00000000",
  u16: "000000000100010000000000000034120000000001000000ddccbbaa00000000",
  u32: "000000000100010000000000040302010000000001000000ddccbbaa00000000",
  u64: "000000000100010008070605040302010000000001000000ddccbbaa00000000",
  f32: "0000000001000100000000000000803f0000000001000000ddccbbaa00000000",
  f64: "0000000001000100000000000000f03f0000000001000000ddccbbaa00000000",
  u32Mask: "000000000100010000000000151213100000000001000000ddccbbaa00000000",
};

function hex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function usedHex(b: MessageBuilder): string {
  return hex(b.segBytes(0).subarray(0, b.segmentWords(0) * 8));
}

function neighbor(): MessageBuilder {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.initStruct(0, 1, 0).setU32(0, 0xaabbccdd);
  return b;
}

function readRoot(b: MessageBuilder) {
  return Message.fromFlat(b.toFlat()).root();
}

describe("struct data setters stay inside the data section", () => {
  test("fresh neighbor matches the 1.4.0 segment and past-end reads return the default", () => {
    const b = neighbor();
    expect(usedHex(b)).toBe(BASE);
    const root = readRoot(b);
    expect(root.getU32(0)).toBe(0);
    expect(root.getU32(4)).toBe(0);
    expect(root.getU32(8, 9)).toBe(9);
    expect(root.getU32(12, 9)).toBe(9);
    expect(root.getU32(16, 0x11111111)).toBe(0x11111111);
    expect(root.getU64(8, 1n)).toBe(1n);
    expect(root.getBool(63)).toBe(false);
    expect(root.getBool(64, true)).toBe(true);
    expect(root.getP(0).getU32(0)).toBe(0xaabbccdd);
  });

  test("setU32(16) leaves the next object's word 0xaabbccdd", () => {
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, 1, 1);
    body.setU32(16, 0x01020304);
    expect(usedHex(b)).toBe(BASE);
    const msg = readRoot(b);
    expect(msg.getU32(16, 0x01020304)).toBe(0x01020304);
    expect(msg.getP(0).getU32(0)).toBe(0xaabbccdd);
  });

  test("each width at the last in-range offset matches the 1.4.0 bytes", () => {
    const cases: { image: string; write: (s: StructBuilder) => void; read: (b: MessageBuilder) => void }[] =
      [
        {
          image: AFTER.bool63,
          write: (s) => s.setBool(63, true),
          read: (b) => expect(readRoot(b).getBool(63)).toBe(true),
        },
        {
          image: AFTER.u8,
          write: (s) => s.setU8(7, 0xa5),
          read: (b) => expect(readRoot(b).getU8(7)).toBe(0xa5),
        },
        {
          image: AFTER.u16,
          write: (s) => s.setU16(6, 0x1234),
          read: (b) => expect(readRoot(b).getU16(6)).toBe(0x1234),
        },
        {
          image: AFTER.u32,
          write: (s) => s.setU32(4, 0x01020304),
          read: (b) => expect(readRoot(b).getU32(4)).toBe(0x01020304),
        },
        {
          image: AFTER.u64,
          write: (s) => s.setU64(0, 0x0102030405060708n),
          read: (b) => expect(readRoot(b).getU64(0)).toBe(0x0102030405060708n),
        },
        {
          image: AFTER.f32,
          write: (s) => s.setF32(4, 1),
          read: (b) => expect(readRoot(b).getF32(4)).toBe(1),
        },
        {
          image: AFTER.f64,
          write: (s) => s.setF64(0, 1),
          read: (b) => expect(readRoot(b).getF64(0)).toBe(1),
        },
        {
          image: AFTER.u32Mask,
          write: (s) => s.setU32(4, 0x11111111, 0x01020304),
          read: (b) => expect(readRoot(b).getU32(4, 0x01020304)).toBe(0x11111111),
        },
      ];
    for (const c of cases) {
      const b = neighbor();
      const body = new StructBuilder(b, 0, 1, 1, 1);
      c.write(body);
      expect(usedHex(b)).toBe(c.image);
      c.read(b);
      expect(readRoot(b).getP(0).getU32(0)).toBe(0xaabbccdd);
    }
  });

  test("each width at the first out-of-range offset leaves the segment unchanged", () => {
    const writes: ((s: StructBuilder) => void)[] = [
      (s) => s.setBool(64, true),
      (s) => s.setU8(8, 0xa5),
      (s) => s.setU16(7, 0x1234),
      (s) => s.setU32(5, 0x01020304),
      (s) => s.setU32(8, 0x01020304),
      (s) => s.setU32(16, 0x01020304),
      (s) => s.setU64(1, 0x0102030405060708n),
      (s) => s.setU64(8, 0x2222222222222222n),
      (s) => s.setF32(5, 1),
      (s) => s.setF32(8, 1),
      (s) => s.setF64(1, 1),
      (s) => s.setF64(8, 1),
      (s) => s.setU32(8, 0x11111111, 0x01020304),
    ];
    for (const write of writes) {
      const b = neighbor();
      const body = new StructBuilder(b, 0, 1, 1, 1);
      write(body);
      expect(usedHex(b)).toBe(BASE);
    }
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, 1, 1);
    for (const write of writes) write(body);
    const root = readRoot(b);
    expect(root.getBool(64, true)).toBe(true);
    expect(root.getU8(8, 0x5a)).toBe(0x5a);
    expect(root.getU16(7, 0x1234)).toBe(0x1234);
    expect(root.getU32(5, 0x01020304)).toBe(0x01020304);
    expect(root.getU32(8, 0x01020304)).toBe(0x01020304);
    expect(root.getU32(16, 0x01020304)).toBe(0x01020304);
    expect(root.getU64(1, 0x0102030405060708n)).toBe(0x0102030405060708n);
    expect(root.getU64(8, 0x2222222222222222n)).toBe(0x2222222222222222n);
    expect(root.getF32(5, 3)).toBe(3);
    expect(root.getF32(8, 3)).toBe(3);
    expect(root.getF64(1, 4)).toBe(4);
    expect(root.getF64(8, 4)).toBe(4);
    expect(root.getP(0).getU32(0)).toBe(0xaabbccdd);
  });

  test("a composite list element store past its data section leaves the next element", () => {
    const b = new MessageBuilder();
    const first = b.initRoot(0, 1).initList(0, 2, 1, 0);
    first.nextElement().setU32(0, 0xaabbccdd);
    const before = usedHex(b);
    first.setU32(5, 0x01020304);
    first.setU32(8, 0x01020304);
    first.setBool(64, false);
    expect(usedHex(b)).toBe(before);
    const spilled = readRoot(b).getP(0);
    expect(spilled.listGetStruct(0).getU32(4, 9)).toBe(9);
    expect(spilled.listGetStruct(0).getBool(63, true)).toBe(true);
    expect(spilled.listGetStruct(0).getBool(64, true)).toBe(true);
    expect(spilled.listGetStruct(1).getU32(0)).toBe(0xaabbccdd);
    expect(spilled.listGetStruct(1).getBool(0)).toBe(true);

    const inRange = new MessageBuilder();
    const el = inRange.initRoot(0, 1).initList(0, 2, 1, 0);
    el.nextElement().setU32(0, 0xaabbccdd);
    el.setU32(4, 0x01020304);
    el.setBool(63, true);
    const got = readRoot(inRange).getP(0);
    expect(got.listGetStruct(0).getU32(4)).toBe(0x81020304);
    expect(got.listGetStruct(0).getBool(63)).toBe(true);
    expect(got.listGetStruct(1).getU32(0)).toBe(0xaabbccdd);
  });

  test("a store past the data section leaves the next word unchanged", () => {
    // Cap'n Proto 1.4.0 StructBuilder::setDataField<uint32_t> element 4 writes
    // 0x01020304 over the next object's word. This library drops that store
    // when those bytes sit inside the live segment.
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, 1, 1);
    body.setU32(16, 0x01020304);
    expect(readRoot(b).getP(0).getU32(0)).toBe(0xaabbccdd);
    expect(usedHex(b)).toBe(BASE);
    const origin = body.word * 8;
    const segEnd = b.segmentWords(body.seg) * 8;
    expect(structDataPlace(body.dwords * 64, 16, 4, 8, origin, segEnd)).toBe(-1);
  });

  test("an empty composite element at the segment end throws BOUNDS", () => {
    const b = new MessageBuilder({ firstWords: 8 });
    const root = b.initRoot(0, 2);
    const el = root.initList(0, 0, 1, 0);
    expect(el.word).toBe(b.segmentWords(el.seg));
    const before = usedHex(b);
    let thrown: unknown;
    try {
      el.setU32(0, 0x01020304);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapnpError);
    expect((thrown as CapnpError).code).toBe("BOUNDS");
    expect(usedHex(b)).toBe(before);
    root.initStruct(1, 1, 0);
    expect(readRoot(b).getP(1).getU32(0)).toBe(0);
  });

  test("a struct whose data words run past the allocation throws BOUNDS", () => {
    const b = new MessageBuilder({ firstWords: 8 });
    const root = b.initRoot(0, 2);
    const wide = new StructBuilder(b, root.seg, root.word, 4, 0);
    const before = usedHex(b);
    let thrown: unknown;
    try {
      wide.setU32(16, 0x01020304);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapnpError);
    expect((thrown as CapnpError).code).toBe("BOUNDS");
    expect(usedHex(b)).toBe(before);
    root.initStruct(1, 1, 0);
    expect(readRoot(b).getP(1).getU32(0)).toBe(0);

    const built = new MessageBuilder({ firstWords: 8 });
    const body = built.initRoot(1, 0);
    body.setU32(0, 0x11111111);
    const msg = Message.fromFlat(built.toFlat());
    const live = msg.root();
    expect(live.getU32(0)).toBe(0x11111111);
    expect(live.getU32(4, 9)).toBe(9);
    const over = Ptr.struct(msg, live.seg, live.word, 4, 0);
    expect(over.getU32(0)).toBe(0x11111111);
    // The widened reader claims 4 data words. Offset 8 is inside that
    // section and the unread bytes are zero, so the read returns 0.
    expect(over.getU32(8)).toBe(0);
  });

  test("a 0-data struct store does not replace its pointer word", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    root.setText(0, "ok");
    const before = usedHex(b);
    root.setU32(0, 0x01020304);
    root.setU64(0, 1n);
    root.setBool(0, true);
    root.setF64(0, 1);
    expect(usedHex(b)).toBe(before);
    const msg = readRoot(b);
    expect(msg.getText(0)).toBe("ok");
    expect(msg.getU32(0, 7)).toBe(7);
    expect(msg.getBool(0, true)).toBe(true);
  });

  test("setBool(2^32 + 129) throws when the byte is past the live segment", () => {
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, (1 << 26) + 3, 1);
    const before = usedHex(b);
    let thrown: unknown;
    try {
      body.setBool(2 ** 32 + 129, true);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapnpError);
    expect((thrown as CapnpError).code).toBe("BOUNDS");
    expect(usedHex(b)).toBe(before);
    expect(readRoot(b).getP(0).getU32(0)).toBe(0xaabbccdd);
  });

  test("setBool(2^32) throws when the byte is past the live segment", () => {
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, (1 << 26) + 3, 1);
    const before = usedHex(b);
    let thrown: unknown;
    try {
      body.setBool(2 ** 32, true);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapnpError);
    expect((thrown as CapnpError).code).toBe("BOUNDS");
    expect(usedHex(b)).toBe(before);
  });

  test("setBool(2^34) throws BOUNDS when the byte is past the segment", () => {
    const b = neighbor();
    const body = new StructBuilder(b, 0, 1, 1, 1);
    const before = usedHex(b);
    let thrown: unknown;
    try {
      body.setBool(2 ** 34, true);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CapnpError);
    expect((thrown as CapnpError).code).toBe("BOUNDS");
    expect(usedHex(b)).toBe(before);
  });

  test("getBool(2^35 + 128) returns the default", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(1, 0);
    b.allocWords(8);
    const origin = root.word * 8;
    b.segBytes(root.seg)[origin + 16] = 0x01;
    const msg = Message.fromFlat(b.toFlat());
    const live = msg.root();
    const over = Ptr.struct(msg, live.seg, live.word, (1 << 29) + 3, 0);
    expect(over.getBool(128)).toBe(true);
    expect(over.getBool(2 ** 35 + 128)).toBe(false);
  });

  test("listGetBool(2^35 + 128) returns false", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    const list = root.initPrimList(0, 1, 8, 1);
    b.allocWords(8);
    const origin = list.word * 8;
    b.segBytes(list.seg)[origin + 16] = 0x01;
    const msg = Message.fromFlat(b.toFlat());
    const live = msg.root().getP(0);
    const wide = Ptr.list(msg, live.seg, live.word, live.esize, 2 ** 35 + 200, 0, 0, 0);
    expect(wide.listGetBool(128)).toBe(true);
    expect(wide.listGetBool(2 ** 35 + 128)).toBe(false);
  });

  test("setBool(2^32) stores when the data section and the segment both hold the bit", () => {
    const words = 67108872;
    const b = new MessageBuilder({ firstWords: words });
    b.allocWords(words);
    const body = new StructBuilder(b, 0, 0, (1 << 26) + 3, 0);
    body.setBool(2 ** 32, true);
    expect(b.segBytes(0)[536870912]).toBe(1);
    const msg = Message.fromSegments([
      { data: b.segBytes(0).subarray(0, words * 8), words },
    ]);
    expect(Ptr.struct(msg, 0, 0, (1 << 26) + 3, 0).getBool(2 ** 32)).toBe(true);
  });

  test("setBool(2^32) drops when the byte is in the segment and past the data section", () => {
    const words = 67108872;
    const b = new MessageBuilder({ firstWords: words });
    b.allocWords(words);
    const body = new StructBuilder(b, 0, 0, 1, 0);
    expect(b.segBytes(0)[536870912]).toBe(0);
    body.setBool(2 ** 32, true);
    expect(b.segBytes(0)[536870912]).toBe(0);
    expect(structDataPlace(body.dwords * 64, 2 ** 32, 1, 1, 0, words * 8)).toBe(-1);
  });
});
