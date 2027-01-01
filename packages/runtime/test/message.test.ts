import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  ElemSize,
  MAX_SEGMENTS,
  Message,
  MessageBuilder,
  PtrKind,
  frameSegments,
  serializeToFlat,
  storeU64,
  wpMakeCap,
  wpMakeFar,
  wpMakeList,
  wpMakeStruct,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const golden = join(here, "golden", "addressbook.bin");

const EMP_UNEMPLOYED = 0;
const EMP_SCHOOL = 2;
const PHONE_MOBILE = 0;
const PHONE_HOME = 1;
const PHONE_WORK = 2;

function verifyAliceBob(book: ReturnType<Message["root"]>): void {
  expect(book.kind).toBe(PtrKind.Struct);
  const people = book.getP(0);
  expect(people.kind).toBe(PtrKind.List);
  expect(people.esize).toBe(ElemSize.Composite);
  expect(people.listLen()).toBe(2);

  const alice = people.listGetP(0);
  expect(alice.getU32(0)).toBe(123);
  expect(alice.getU16(4)).toBe(EMP_SCHOOL);
  expect(alice.getText(0)).toBe("Alice");
  expect(alice.getText(1)).toBe("alice@example.com");
  expect(alice.getText(3)).toBe("MIT");
  const aPhones = alice.getP(2);
  expect(aPhones.listLen()).toBe(1);
  const ap0 = aPhones.listGetP(0);
  expect(ap0.getU16(0)).toBe(PHONE_MOBILE);
  expect(ap0.getText(0)).toBe("555-1212");

  const bob = people.listGetP(1);
  expect(bob.getU32(0)).toBe(456);
  expect(bob.getU16(4)).toBe(EMP_UNEMPLOYED);
  expect(bob.getText(0)).toBe("Bob");
  expect(bob.getText(1)).toBe("bob@example.com");
  const bPhones = bob.getP(2);
  expect(bPhones.listLen()).toBe(2);
  expect(bPhones.listGetP(0).getU16(0)).toBe(PHONE_HOME);
  expect(bPhones.listGetP(0).getText(0)).toBe("555-4567");
  expect(bPhones.listGetP(1).getU16(0)).toBe(PHONE_WORK);
  expect(bPhones.listGetP(1).getText(0)).toBe("555-7654");
}

describe("Message reader", () => {
  test("decode addressbook.bin golden Alice/Bob", () => {
    const bin = readFileSync(golden);
    const msg = Message.fromFlat(new Uint8Array(bin));
    verifyAliceBob(msg.root());
  });

  test("viewFlat zero-copy matches fromFlat", () => {
    const bin = new Uint8Array(readFileSync(golden));
    const msg = Message.viewFlat(bin);
    verifyAliceBob(msg.root());
  });

  test("double-far fixture root", () => {
    const seg0 = new Uint8Array(8);
    const seg1 = new Uint8Array(16);
    const seg2 = new Uint8Array(8);
    storeU64(seg0, 0, wpMakeFar(true, 0, 1));
    storeU64(seg1, 0, wpMakeFar(false, 0, 2));
    storeU64(seg1, 8, wpMakeStruct(0, 1, 0));
    storeU64(seg2, 0, 4242n);

    const msg = Message.fromSegments([
      { data: seg0, words: 1 },
      { data: seg1, words: 2 },
      { data: seg2, words: 1 },
    ]);
    const r = msg.root();
    expect(r.kind).toBe(PtrKind.Struct);
    expect(r.getU64(0)).toBe(4242n);

    const framed = serializeToFlat(msg);
    const again = Message.fromFlat(framed);
    expect(again.segmentCount).toBe(3);
    expect(again.root().getU64(0)).toBe(4242n);
  });

  test("double-far nested struct and List(Text) fixture", () => {
    // seg0: double-far → pad in seg1
    // seg1 pad: far → body in seg2; tag struct 0d 2p
    // seg2: body [p0 far→nested in seg3][p1 far→List(Text) in seg3]
    // seg3: nested struct 1d0p = 0xbeef; List(Text) landing + content; texts
    const seg0 = new Uint8Array(8);
    const seg1 = new Uint8Array(16);
    const seg2 = new Uint8Array(16);
    const seg3 = new Uint8Array(8 * 10);

    storeU64(seg0, 0, wpMakeFar(true, 0, 1));
    storeU64(seg1, 0, wpMakeFar(false, 0, 2));
    storeU64(seg1, 8, wpMakeStruct(0, 0, 2));

    // Root body in seg2: two far single pads into seg3.
    storeU64(seg2, 0, wpMakeFar(false, 1, 3)); // pad at seg3 word 1 → nested
    storeU64(seg2, 8, wpMakeFar(false, 3, 3)); // pad at seg3 word 3 → List(Text)

    // seg3 layout:
    // 0: nested data word 0xbeef
    // 1: landing pad struct(0, 1, 0) offset -2 → word 0
    // 2: reserved / list content starts later
    // 3: landing pad list(pointer, 2) offset 0 → word 4
    // 4-5: List(Text) elements → text at 6 and 8
    // 6-7: "hi\0"
    // 8-9: "far\0"
    storeU64(seg3, 0, 0xbeefn);
    storeU64(seg3, 8, wpMakeStruct(-2, 1, 0));
    storeU64(seg3, 24, wpMakeList(0, ElemSize.Pointer, 2));
    storeU64(seg3, 32, wpMakeList(1, ElemSize.Byte, 3)); // word 4 → word 6, "hi\0"
    storeU64(seg3, 40, wpMakeList(2, ElemSize.Byte, 4)); // word 5 → word 8, "far\0"
    // text bytes
    seg3[48] = 0x68; // h
    seg3[49] = 0x69; // i
    seg3[50] = 0;
    seg3[64] = 0x66; // f
    seg3[65] = 0x61; // a
    seg3[66] = 0x72; // r
    seg3[67] = 0;

    const msg = Message.fromSegments([
      { data: seg0, words: 1 },
      { data: seg1, words: 2 },
      { data: seg2, words: 2 },
      { data: seg3, words: 10 },
    ]);
    const root = msg.root();
    expect(root.kind).toBe(PtrKind.Struct);
    expect(root.pwords).toBe(2);
    expect(root.getP(0).getU64(0)).toBe(0xbeefn);
    const texts = root.getP(1);
    expect(texts.kind).toBe(PtrKind.List);
    expect(texts.esize).toBe(ElemSize.Pointer);
    expect(texts.listLen()).toBe(2);
    expect(texts.listGetText(0)).toBe("hi");
    expect(texts.listGetText(1)).toBe("far");

    const again = Message.fromFlat(serializeToFlat(msg));
    expect(again.segmentCount).toBe(4);
    expect(again.root().getP(0).getU64(0)).toBe(0xbeefn);
    expect(again.root().getP(1).listGetText(1)).toBe("far");
  });

  test("Text field and List(Text) reads keep a leading BOM", () => {
    const root = Message.fromSegments([{ data: bomTextSegment(), words: 8 }]).root();
    expect(root.getText(0)).toBe("\ufeffa");
    expect(root.getP(1).listGetText(0)).toBe("\ufeffb");
    expect(root.getP(1).listGetText(1)).toBe("c");
  });

  test.skipIf(!hasCapnp())("the BOM Text segment is what capnp encode writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "capnp-bom-"));
    try {
      const schema = join(dir, "l.capnp");
      writeFileSync(schema, "@0xd2f3c8a1b4e5f602;\nstruct L { t @0 :Text; tl @1 :List(Text); }\n");
      const r = spawnSync("capnp", ["encode", "--flat", schema, "L"], {
        input: '(t = "\\xef\\xbb\\xbfa", tl = ["\\xef\\xbb\\xbfb", "c"])',
      });
      expect(r.status).toBe(0);
      expect([...new Uint8Array(r.stdout)]).toEqual([...bomTextSegment()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Root struct 0d 2p: p0 Text "\ufeffa", p1 List(Text) ["\ufeffb", "c"]. */
function bomTextSegment(): Uint8Array {
  const seg = new Uint8Array(8 * 8);
  storeU64(seg, 0, wpMakeStruct(0, 0, 2));
  storeU64(seg, 8, wpMakeList(1, ElemSize.Byte, 5));
  storeU64(seg, 16, wpMakeList(1, ElemSize.Pointer, 2));
  seg.set([0xef, 0xbb, 0xbf, 0x61], 24);
  storeU64(seg, 32, wpMakeList(1, ElemSize.Byte, 5));
  storeU64(seg, 40, wpMakeList(1, ElemSize.Byte, 2));
  seg.set([0xef, 0xbb, 0xbf, 0x62], 48);
  seg.set([0x63], 56);
  return seg;
}

function hasCapnp(): boolean {
  return spawnSync("capnp", ["--version"], { encoding: "utf8" }).status === 0;
}

describe("frameSegments / fromSegments guards", () => {
  test("frameSegments advances body by words*8 for {data,words}", () => {
    // Oversized data buffer: only first words*8 bytes are framed, and the
    // body cursor must still advance by the declared size (no overlap).
    const data0 = new Uint8Array(32);
    data0[0] = 0xaa;
    const data1 = new Uint8Array(16);
    data1[0] = 0xbb;
    const framed = frameSegments([
      { data: data0, words: 1 },
      { data: data1, words: 1 },
    ]);
    // table: nsegs-1=1, sizes=[1,1], pad 4 → 12+4=16 table bytes
    expect(framed.byteLength).toBe(16 + 16);
    expect(framed[16]).toBe(0xaa);
    expect(framed[24]).toBe(0xbb);
  });

  test("frameSegments rejects short segment buffer", () => {
    try {
      frameSegments([{ data: new Uint8Array(4), words: 1 }]);
      expect.unreachable("expected CapnpError FRAMING");
    } catch (e) {
      expect(e).toBeInstanceOf(CapnpError);
      expect((e as CapnpError).code).toBe("FRAMING");
    }
  });

  test("frameSegments enforces MAX_SEGMENTS", () => {
    const segs = Array.from({ length: MAX_SEGMENTS + 1 }, () => new Uint8Array(8));
    try {
      frameSegments(segs);
      expect.unreachable("expected CapnpError FRAMING");
    } catch (e) {
      expect(e).toBeInstanceOf(CapnpError);
      expect((e as CapnpError).code).toBe("FRAMING");
    }
  });

  test("fromSegments/asView requires byteLength >= words*8", () => {
    try {
      Message.fromSegments([{ data: new Uint8Array(4), words: 1 }]);
      expect.unreachable("expected CapnpError FRAMING");
    } catch (e) {
      expect(e).toBeInstanceOf(CapnpError);
      expect((e as CapnpError).code).toBe("FRAMING");
    }
  });
});

describe("capability pointer reserved bits", () => {
  test("nonzero B field is KIND", () => {
    // A=3 (cap), B (bits 2..31) nonzero, C=index.
    const bad = 3n | (1n << 2n) | (5n << 32n);
    const buf = new Uint8Array(8);
    storeU64(buf, 0, bad);
    try {
      Message.fromSegments([buf]).root();
      expect.unreachable("expected CapnpError KIND");
    } catch (e) {
      expect(e).toBeInstanceOf(CapnpError);
      expect((e as CapnpError).code).toBe("KIND");
      expect((e as CapnpError).message).toBe(
        "expected ref->kind() == WirePointer::STRUCT [3 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected.",
      );
    }
    const field = new Uint8Array(16);
    storeU64(field, 0, 0x0001_0000_0000_0000n);
    storeU64(field, 8, bad);
    try {
      Message.fromSegments([field]).root().getP(0);
      expect.unreachable("expected CapnpError KIND");
    } catch (e) {
      expect(e).toBeInstanceOf(CapnpError);
      expect((e as CapnpError).code).toBe("KIND");
      expect((e as CapnpError).message).toBe("Unknown pointer type.");
    }
  });

  test("a null struct pointer reads schema defaults", () => {
    const b = new MessageBuilder();
    b.initRoot(0, 1);
    const inner = Message.fromFlat(b.toFlat()).root().getP(0);
    expect(inner.kind).toBe(PtrKind.Null);
    expect(inner.getText(0, "inner-default")).toBe("inner-default");
    expect(inner.getU32(0, 7)).toBe(7);
    expect(inner.getP(1).kind).toBe(PtrKind.Null);
  });

  test("well-formed cap pointer resolves", () => {
    const buf = new Uint8Array(8);
    storeU64(buf, 0, wpMakeCap(42));
    const p = Message.fromSegments([buf]).root();
    expect(p.kind).toBe(PtrKind.Cap);
    expect(p.count).toBe(42);
    expect(p.isFarCapability).toBe(false);
  });

  test("a cap pointer behind a far or double-far pointer is marked", () => {
    const single = new Uint8Array(24);
    storeU64(single, 0, wpMakeFar(false, 2, 0));
    storeU64(single, 16, wpMakeCap(4));
    const far = Message.fromSegments([single]).root();
    expect(far.kind).toBe(PtrKind.Cap);
    expect(far.count).toBe(4);
    expect(far.isFarCapability).toBe(true);

    const double = new Uint8Array(32);
    storeU64(double, 0, wpMakeFar(true, 1, 0));
    storeU64(double, 8, wpMakeFar(false, 3, 0));
    storeU64(double, 16, wpMakeCap(5));
    const doubleFar = Message.fromSegments([double]).root();
    expect(doubleFar.kind).toBe(PtrKind.Cap);
    expect(doubleFar.count).toBe(5);
    expect(doubleFar.isFarCapability).toBe(true);
  });
});
