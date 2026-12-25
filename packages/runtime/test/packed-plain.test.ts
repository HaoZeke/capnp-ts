/**
 * `pack` and `unpack` beside a codec that takes encoding.html word by word, on
 * random words of every density, on cut input and on damaged input.
 */
import { describe, expect, test } from "bun:test";
import { storeU32 } from "../src/endian.ts";
import { CapnpError } from "../src/kinds.ts";
import { pack, unpack } from "../src/packed.ts";

type Roll = (n: number) => number;

/** Deterministic PRNG (mulberry32) that gives a whole number below `n`. */
function dice(seed: number): Roll {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** How likely a byte is zero, in eighths: zero words, sparse, nearly full and full ones. */
const ZEROS_IN_EIGHT = [8, 5, 1, 0];

/** `count` words. One kind of word follows another, sometimes for more than a run can hold. */
function randomWords(roll: Roll, count: number): Uint8Array {
  const out = new Uint8Array(count * 8);
  let at = 0;
  while (at < out.length) {
    const zeros = ZEROS_IN_EIGHT[roll(4)]!;
    const words = roll(12) === 0 ? 200 + roll(400) : 1 + roll(5);
    const end = Math.min(out.length, at + words * 8);
    for (; at < end; at++) if (roll(8) >= zeros) out[at] = 1 + roll(255);
  }
  return out;
}

/** A stream frame in the pieces that C++ writes: the segment table, then each segment. */
function frame(segments: readonly Uint8Array[]): Uint8Array[] {
  const table = new Uint8Array(Math.ceil((segments.length + 1) / 2) * 8);
  storeU32(table, 0, segments.length - 1);
  segments.forEach((segment, i) => storeU32(table, 4 + 4 * i, segment.length / 8));
  return [table, ...segments];
}

function randomFrame(roll: Roll): Uint8Array[] {
  const segments = [randomWords(roll, 1 + roll(40))];
  for (let more = roll(5); more > 0; more--) segments.push(randomWords(roll, roll(40)));
  return frame(segments);
}

const joined = (pieces: readonly Uint8Array[]): Uint8Array =>
  Uint8Array.from(pieces.flatMap((piece) => [...piece]));

function plainPack(pieces: readonly Uint8Array[]): Uint8Array {
  const out: number[] = [];
  for (const piece of pieces) {
    const words: number[][] = [];
    for (let at = 0; at < piece.length; at += 8) words.push([...piece.subarray(at, at + 8)]);
    let w = 0;
    while (w < words.length) {
      const word = words[w++]!;
      const payload = word.filter((byte) => byte !== 0);
      out.push(word.reduce((tag, byte, k) => (byte === 0 ? tag : tag | (1 << k)), 0));
      out.push(...payload);
      if (payload.length !== 0 && payload.length !== 8) continue;

      const mostZeros = payload.length === 0 ? 8 : 1;
      const leastZeros = payload.length === 0 ? 8 : 0;
      const run: number[][] = [];
      while (w < words.length && run.length < 255) {
        const zeros = words[w]!.filter((byte) => byte === 0).length;
        if (zeros < leastZeros || zeros > mostZeros) break;
        run.push(words[w++]!);
      }
      out.push(run.length);
      if (payload.length === 8) out.push(...run.flat());
    }
  }
  return Uint8Array.from(out);
}

/** What the tags unpack to, up to the first one whose bytes are not all there. */
function plainUnpack(packed: Uint8Array): { bytes: Uint8Array; whole: boolean } {
  const out: number[] = [];
  let at = 0;
  while (at < packed.length) {
    const tag = packed[at]!;
    let next = at + 1;
    const word = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => ((tag >> k) & 1 ? packed[next++]! : 0));
    const run = tag === 0 || tag === 0xff ? packed[next++]! * 8 : 0;
    const end = tag === 0xff ? next + run : next;
    if (!(end <= packed.length)) return { bytes: Uint8Array.from(out), whole: false };
    out.push(...word);
    for (let i = 0; i < run; i++) out.push(tag === 0 ? 0 : packed[next + i]!);
    at = end;
  }
  return { bytes: Uint8Array.from(out), whole: true };
}

/** The result of `unpack`, or the `CapnpError` that it throws. */
function tryUnpack(packed: Uint8Array, maxWords?: number): Uint8Array | CapnpError {
  try {
    return unpack(packed, maxWords === undefined ? undefined : { maxWords });
  } catch (err) {
    if (err instanceof CapnpError) return err;
    throw err;
  }
}

function expectPackedError(result: Uint8Array | CapnpError): void {
  expect(result).toBeInstanceOf(CapnpError);
  expect((result as CapnpError).code).toBe("PACKED");
}

describe("packed codec beside a plain one", () => {
  test("words without a frame", () => {
    const roll = dice(1);
    for (let i = 0; i < 60; i++) {
      const raw = randomWords(roll, 1 + roll(700));
      raw.fill(0xee, 0, 4); // No segment table begins like this.
      const packed = pack(raw);
      expect(packed).toEqual(plainPack([raw]));
      expect(unpack(packed)).toEqual(raw);
    }
  });

  test("runs around the longest one that a count can say", () => {
    for (const byte of [0, 0x5a]) {
      for (const count of [1, 2, 255, 256, 257, 511, 512, 513, 769]) {
        const raw = new Uint8Array(count * 8).fill(byte);
        const packed = pack(raw);
        expect(packed).toEqual(plainPack([raw]));
        expect(unpack(packed)).toEqual(raw);
      }
    }
  });

  test("one message and several in a row", () => {
    const roll = dice(2);
    for (let i = 0; i < 120; i++) {
      const pieces = randomFrame(roll);
      for (let more = roll(3); more > 0; more--) pieces.push(...randomFrame(roll));
      const flat = joined(pieces);
      const packed = pack(flat);
      expect(packed).toEqual(plainPack(pieces));
      expect(unpack(packed)).toEqual(flat);
    }
  });

  test("a view into a larger buffer", () => {
    const flat = joined(randomFrame(dice(3)));
    const around = new Uint8Array(flat.length + 11).fill(0x77);
    around.set(flat, 5);
    const packed = pack(around.subarray(5, 5 + flat.length));
    expect(packed).toEqual(pack(flat));
    expect(packed.byteLength).toBe(packed.buffer.byteLength);
    around.fill(0x77);
    around.set(packed, 3);
    expect(unpack(around.subarray(3, 3 + packed.length))).toEqual(flat);
  });

  test("a cut message gives its first words when the cut is between two tags", () => {
    const roll = dice(4);
    let between = 0;
    for (let i = 0; i < 12; i++) {
      const packed = pack(joined(randomFrame(roll)));
      for (let length = 0; length < packed.length; length++) {
        const cut = packed.subarray(0, length);
        const plain = plainUnpack(cut);
        const result = tryUnpack(cut);
        if (plain.whole) {
          expect(result).toEqual(plain.bytes);
          between++;
        } else {
          expectPackedError(result);
        }
      }
    }
    expect(between).toBeGreaterThan(100);
  });

  test("a whole message in front of a cut one", () => {
    const roll = dice(5);
    for (let i = 0; i < 40; i++) {
      const first = joined(randomFrame(roll));
      const packed = pack(first);
      const behind = Uint8Array.from([...packed, 0x03, 0x01]);
      expect(unpack(behind)).toEqual(first);
    }
  });

  test("damaged input gives what its tags say, or an error", () => {
    const roll = dice(6);
    const seen = { all: 0, first: 0, error: 0 };
    for (let i = 0; i < 1500; i++) {
      const packed = pack(joined(randomFrame(roll)));
      for (let hits = 1 + roll(3); hits > 0; hits--) packed[roll(packed.length)] = roll(256);
      const result = tryUnpack(packed);
      if (result instanceof CapnpError) {
        expect(["PACKED", "FRAMING"]).toContain(result.code);
        seen.error++;
        continue;
      }
      const plain = plainUnpack(packed);
      if (plain.whole) {
        expect(result).toEqual(plain.bytes);
        seen.all++;
      } else {
        // The first message is whole, and the damage is behind it.
        expect(result).toEqual(plain.bytes.slice(0, result.length));
        seen.first++;
      }
    }
    expect(seen.all).toBeGreaterThan(100);
    expect(seen.error).toBeGreaterThan(100);
  });

  test("the word cap is the size of the largest result", () => {
    const roll = dice(7);
    for (let i = 0; i < 40; i++) {
      const flat = joined(randomFrame(roll));
      const packed = pack(flat);
      const words = flat.length / 8;
      expect(tryUnpack(packed, words)).toEqual(flat);
      expectPackedError(tryUnpack(packed, words - 1));
    }
  });

  test("without a word cap the first message is still read as C++ reads it", () => {
    const flat = joined(randomFrame(dice(8)));
    expect(tryUnpack(pack(flat), Infinity)).toEqual(flat);
    // Four segments, so a table of three words. The zero run is one word too long for it.
    expectPackedError(tryUnpack(new Uint8Array([0x11, 0x03, 0x01, 0x00, 0x02]), Infinity));
  });
});
