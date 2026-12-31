/**
 * `readPackedFrame` and `readPackedMessage` against C++ 1.6.1 `PackedMessageReader`.
 *
 * Expectations come from a C++ 1.6.1 program that reads each input with
 * `capnp::PackedMessageReader` over a `kj::ArrayInputStream` (default
 * `ReaderOptions`), touches every segment, and prints the segment word counts
 * and the bytes consumed, or the exception description.
 */
import { describe, expect, test } from "bun:test";
import { storeU32 } from "../src/endian.ts";
import { CapnpError } from "../src/kinds.ts";
import { pack, readPackedFrame, readPackedMessage, unpack } from "../src/packed.ts";

const hex = (s: string): Uint8Array =>
  Uint8Array.from(s.match(/../g) ?? [], (x) => Number.parseInt(x, 16));

/** A stream frame whose segments hold zero words. */
function zeroFrame(sizes: readonly number[]): Uint8Array {
  const table = (4 + 4 * sizes.length + 7) & ~7;
  const out = new Uint8Array(table + 8 * sizes.reduce((a, b) => a + b, 0));
  storeU32(out, 0, sizes.length - 1);
  sizes.forEach((words, i) => storeU32(out, 4 + 4 * i, words));
  return out;
}

function segmentWords(input: Uint8Array): { sizes: string; end: number } {
  const { end } = readPackedFrame(input);
  const msg = readPackedMessage(input);
  return { sizes: msg.segments.map((s) => s.byteLength / 8).join(","), end };
}

function readError(input: Uint8Array): string {
  try {
    readPackedFrame(input);
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    return (err as CapnpError).message;
  }
  throw new Error("expected readPackedFrame to throw");
}

describe("packed message reads that C++ 1.6.1 accepts", () => {
  const accepted: [string, Uint8Array, string, number][] = [
    ["an empty one-segment message", hex("0000"), "0", 2],
    ["bytes after the message are left alone", hex("0000000000"), "0", 2],
    ["a zero run may cross between segments", hex("11010201020003"), "2,2", 7],
    ["a verbatim run may end on the last segment word", hex("1001ff010203040506070800"), "1", 12],
    ["the second message is not read", hex("10010101" + "1001"), "1", 4],
    ["511 empty segments", pack(zeroFrame(new Array(511).fill(0))), new Array(511).fill(0).join(","), 5],
  ];
  for (const [name, input, sizes, end] of accepted) {
    test(name, () => {
      expect(segmentWords(input)).toEqual({ sizes, end });
    });
  }

  test("the frame holds the bytes C++ reads", () => {
    const { frame, end } = readPackedFrame(hex("10010101" + "10010102"));
    expect(frame).toEqual(hex("0000000001000000" + "0100000000000000"));
    expect(end).toBe(4);
    const next = readPackedFrame(hex("10010101" + "10010102"), { offset: end });
    expect(next.frame).toEqual(hex("0000000001000000" + "0200000000000000"));
    expect(next.end).toBe(8);
  });
});

describe("packed message reads that C++ 1.6.1 rejects", () => {
  const rejected: [string, Uint8Array, RegExp][] = [
    ["empty input", hex(""), /^Premature EOF$/],
    ["a zero tag without its count", hex("00"), /^Premature EOF$/],
    ["a tag without its bytes", hex("10"), /^Premature EOF$/],
    ["a verbatim word without its count", hex("ff0102030405060708"), /^Premature EOF$/],
    ["a segment without its words", hex("1001"), /^Premature EOF$/],
    [
      "a zero run past the first word",
      hex("0010"),
      /^expected runLength <= outEnd - out \[128 <= 0\]; Packed input did not end cleanly on a segment boundary\.$/,
    ],
    [
      "a zero run past the segment table",
      hex("1103010002"),
      /\[16 <= 8\]; Packed input did not end cleanly on a segment boundary\.$/,
    ],
    [
      "a zero run from the segment table into a segment",
      hex("1102010001"),
      /\[8 <= 0\]; Packed input did not end cleanly on a segment boundary\.$/,
    ],
    [
      "a verbatim run past the last segment",
      hex("1001ff0102030405060708010102030405060708"),
      /\[8 <= 0\]; Packed input did not end cleanly on a segment boundary\.$/,
    ],
    [
      "512 empty segments",
      pack(zeroFrame(new Array(512).fill(0))),
      /^expected firstWord\[0\]\.get\(\) < 511 \[511 < 511\]; Message has too many segments\.$/,
    ],
    [
      "512 segments with a word in the first",
      pack(zeroFrame([1, ...new Array(511).fill(0)])),
      /\[511 < 511\]; Message has too many segments\.$/,
    ],
    [
      "segments past the traversal limit",
      hex("500180"),
      /^expected totalWords <= options\.traversalLimitInWords \[8388609 <= 8388608\]; Message is too large\./,
    ],
    ["8 Mi words that are not there", hex("4080"), /^Premature EOF$/],
  ];
  for (const [name, input, message] of rejected) {
    test(name, () => {
      expect(readError(input)).toMatch(message);
    });
  }

  test("the traversal limit is an option", () => {
    expect(readError(hex("10020000"))).toBe("Premature EOF");
    expect(readError(hex("1003"))).toBe("Premature EOF");
    expect(() => readPackedFrame(hex("1003"), { traversalWords: 2 })).toThrow(
      "[3 <= 2]; Message is too large.",
    );
  });

  // A packed one-segment message of `words` zero words, in zero runs of 256 words.
  function zeroSegment(words: number): Uint8Array {
    const first = new Uint8Array(8);
    storeU32(first, 4, words);
    const out = [...pack(first)];
    for (let left = words; left > 0; left -= 256) out.push(0, Math.min(left, 256) - 1);
    return new Uint8Array(out);
  }

  // capnp 1.6.1 PackedMessageReader over kj::ArrayInputStream, default ReaderOptions:
  //   seg-8388608.packed  OK  1 segment of 8388608 words, 65538 bytes read
  //   seg-8388609.packed  ERROR  ...[8388609 <= 8388608]; Message is too large. ...
  test("the traversal limit counts segment words, not the segment table", () => {
    const input = zeroSegment(8388608);
    expect(input.byteLength).toBe(65538);
    const { frame, end } = readPackedFrame(input);
    expect(end).toBe(65538);
    expect(frame.byteLength).toBe(8 + 8388608 * 8);
    expect(readError(zeroSegment(8388609))).toMatch(
      /^expected totalWords <= options\.traversalLimitInWords \[8388609 <= 8388608\]; Message is too large\./,
    );
    expect(readPackedFrame(zeroSegment(4), { traversalWords: 4 }).frame.byteLength).toBe(40);
    expect(() => readPackedFrame(zeroSegment(5), { traversalWords: 4 })).toThrow("[5 <= 4]");
  });

  function argError(read: () => unknown): string {
    try {
      read();
    } catch (err) {
      expect(err).toBeInstanceOf(CapnpError);
      return `${(err as CapnpError).code} ${(err as CapnpError).message}`;
    }
    throw new Error("expected the read to throw");
  }

  test("a traversal limit that is not Infinity or a whole number of 0 or more throws before reading", () => {
    const tooLarge = zeroSegment(8388609);
    for (const traversalWords of [NaN, -Infinity, -1, 1.5, 2 ** 53]) {
      for (const read of [readPackedFrame, readPackedMessage]) {
        expect(argError(() => read(tooLarge, { traversalWords }))).toBe(
          "ARG traversalWords must be Infinity or a whole number, 0 or more",
        );
      }
    }
    expect(readPackedFrame(zeroSegment(0), { traversalWords: 0 }).frame.byteLength).toBe(8);
    // Infinity is no limit.
    expect(readPackedFrame(tooLarge, { traversalWords: Infinity }).frame.byteLength).toBe(8 + 8388609 * 8);
  });

  test("a nesting limit that is not Infinity or a C++ int throws before reading", () => {
    for (const depthLimit of [NaN, -Infinity, 1.5, 2 ** 31, -(2 ** 31) - 1]) {
      expect(argError(() => readPackedMessage(zeroSegment(8388609), { depthLimit }))).toBe(
        "ARG depthLimit must be Infinity or a whole number from -2147483648 to 2147483647",
      );
    }
    // capnp 1.6.1 getRoot with nestingLimit 0, from canonical-reader-limits-oracle.c++.
    const small = pack(
      hex("0000000004000000" + "00000000010001008877665544332211010000001a0000000102030000000000"),
    );
    expect(argError(() => readPackedMessage(small, { depthLimit: 0 }).root())).toBe(
      "DEPTH expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    );
    expect(readPackedMessage(small, { depthLimit: 1 }).root().dwords).toBe(1);
    expect(readPackedMessage(small, { depthLimit: Infinity }).root().dwords).toBe(1);
    // A negative limit is a C++ int too: getRoot reports it as it is.
    expect(argError(() => readPackedMessage(small, { depthLimit: -1 }).root())).toBe(
      "DEPTH expected nestingLimit > 0 [-1 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    );
  });

  test("unpack still decodes the raw words of input the reader rejects", () => {
    expect(unpack(hex(""))).toEqual(new Uint8Array(0));
    expect(unpack(hex("0010"))).toEqual(new Uint8Array(136));
    expect(unpack(pack(zeroFrame(new Array(512).fill(0)))).byteLength).toBe(2056);
  });
});
