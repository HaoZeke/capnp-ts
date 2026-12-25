/** The halves of a pointer word are the fields that `pointer.ts` names for the whole word. */
import { describe, expect, test } from "bun:test";
import {
  MessageBuilder,
  WireKind,
  loadU64,
  storeU64,
  wpCapIndex,
  wpCompositeElementCount,
  wpFarOff,
  wpFarSeg,
  wpFarTwo,
  wpKind,
  wpListCount,
  wpListEsize,
  wpMakeCap,
  wpMakeFar,
  wpMakeList,
  wpMakeStruct,
  wpOffset,
  wpStructDwords,
  wpStructPwords,
} from "../src/index.ts";
import {
  countOf,
  dwordsOf,
  esizeOf,
  farLo,
  hiOf,
  idOf,
  isDoubleFar,
  kindOf,
  listHi,
  loOf,
  nearLo,
  offsetOf,
  padOf,
  pwordsOf,
  storePointer,
  structHi,
  tagCountOf,
} from "../src/halves.ts";

const OFFSETS = [-(2 ** 29), -12345, -1, 0, 1, 12345, 2 ** 29 - 1];
const SIZES = [0, 1, 0x7fff, 0x8000, 0xffff];
const COUNTS = [0, 1, 12345, 2 ** 28, 2 ** 29 - 1];
const SEGMENTS = [0, 1, 511, 2 ** 31, 2 ** 32 - 1];

const buf = new Uint8Array(24);

/** The word that two halves make, stored between two other words. */
function stored(lo: number, hi: number): bigint {
  buf.fill(0xff);
  storePointer(buf, 1, lo, hi);
  expect(loadU64(buf, 0)).toBe(2n ** 64n - 1n);
  expect(loadU64(buf, 16)).toBe(2n ** 64n - 1n);
  return loadU64(buf, 8);
}

/** The halves of a word. */
function halves(word: bigint): { lo: number; hi: number } {
  storeU64(buf, 8, word);
  return { lo: loOf(buf, 1), hi: hiOf(buf, 1) };
}

describe("halves of a pointer word", () => {
  test("struct pointers", () => {
    for (const offset of OFFSETS) {
      for (const dwords of SIZES) {
        for (const pwords of SIZES) {
          const word = wpMakeStruct(offset, dwords, pwords);
          expect(stored(nearLo(WireKind.Struct, offset), structHi(dwords, pwords))).toBe(word);
          const { lo, hi } = halves(word);
          expect([kindOf(lo), offsetOf(lo), dwordsOf(hi), pwordsOf(hi)]).toEqual([
            wpKind(word),
            wpOffset(word),
            wpStructDwords(word),
            wpStructPwords(word),
          ]);
          expect(tagCountOf(lo)).toBe(wpCompositeElementCount(word));
        }
      }
    }
  });

  test("list pointers", () => {
    for (const offset of OFFSETS) {
      for (let esize = 0; esize < 8; esize++) {
        for (const count of COUNTS) {
          const word = wpMakeList(offset, esize, count);
          expect(stored(nearLo(WireKind.List, offset), listHi(esize, count))).toBe(word);
          const { lo, hi } = halves(word);
          expect([kindOf(lo), offsetOf(lo), esizeOf(hi), countOf(hi)]).toEqual([
            wpKind(word),
            wpOffset(word),
            wpListEsize(word),
            wpListCount(word),
          ]);
        }
      }
    }
  });

  test("far pointers and capabilities", () => {
    for (const segment of SEGMENTS) {
      for (const pad of COUNTS) {
        for (const double of [false, true]) {
          const word = wpMakeFar(double, pad, segment);
          expect(stored(farLo(pad, double), segment)).toBe(word);
          const { lo, hi } = halves(word);
          expect([kindOf(lo), padOf(lo), isDoubleFar(lo), idOf(hi)]).toEqual([
            wpKind(word),
            wpFarOff(word),
            wpFarTwo(word),
            wpFarSeg(word),
          ]);
        }
      }
      const cap = halves(wpMakeCap(segment));
      expect(cap.lo).toBe(WireKind.Cap);
      expect(idOf(cap.hi)).toBe(wpCapIndex(wpMakeCap(segment)));
    }
  });

  test("a builder writes them near, through a pad and through two pads", () => {
    const near = new MessageBuilder();
    near.initRoot(0, 1).initStruct(0, 2, 3);
    expect(near.loadW(0, 0)).toBe(wpMakeStruct(0, 0, 1));
    expect(near.loadW(0, 1)).toBe(wpMakeStruct(0, 2, 3));

    // The root fills its segment, so the text is in the next one and its pad behind it.
    const far = new MessageBuilder({ firstWords: 2 });
    far.initRoot(0, 1).setText(0, "abc");
    expect(far.loadW(0, 1)).toBe(wpMakeFar(false, 1, 1));
    expect(far.loadW(1, 1)).toBe(wpMakeList(-2, 2, 4));

    // The segment of the text has no word left either.
    const double = new MessageBuilder({ firstWords: 2, fixedSegmentGrowth: true });
    double.initRoot(0, 1).setText(0, "abcdefghijk");
    expect(double.loadW(0, 1)).toBe(wpMakeFar(true, 0, 2));
    expect(double.loadW(2, 0)).toBe(wpMakeFar(false, 0, 1));
    expect(double.loadW(2, 1)).toBe(wpMakeList(0, 2, 12));
  });

  test("a builder writes the tag of a list of structs", () => {
    const b = new MessageBuilder();
    b.initRoot(0, 1).initList(0, 5, 2, 1);
    expect(b.loadW(0, 1)).toBe(wpMakeList(0, 7, 15));
    expect(b.loadW(0, 2)).toBe(wpMakeStruct(5, 2, 1));
  });
});
