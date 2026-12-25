/**
 * Short texts are read without `TextDecoder` and written without `TextEncoder`.
 * The result has to be the one they give, for every length and for bytes that
 * are not ASCII or not UTF-8.
 */
import { describe, expect, test } from "bun:test";
import { ElemSize, Message, MessageBuilder, StructBuilder } from "../src/index.ts";
import { decodeUtf8 } from "../src/wire-text.ts";

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

/** `length` bytes of printable ASCII. */
function ascii(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => 0x21 + ((i * 7) % 90));
}

/** A copy of `bytes` with `patch` written over it at `at`. */
function patched(bytes: Uint8Array, at: number, patch: readonly number[]): Uint8Array {
  const copy = bytes.slice();
  patch.forEach((byte, i) => {
    if (at + i < copy.length) copy[at + i] = byte;
  });
  return copy;
}

/** Each text as a field and as the element of a list, the last one at the end of its segment. */
function readBack(texts: Uint8Array[]): { fields: string[]; elements: string[] } {
  const b = new MessageBuilder();
  const root = b.initRoot(0, texts.length + 1);
  const list = root.initPointerList(texts.length, texts.length);
  texts.forEach((bytes, i) => {
    root.setTextBytes(i, bytes);
    new StructBuilder(b, list.seg, list.word + i, 0, 1).setTextBytes(0, bytes);
  });
  const r = Message.fromFlat(b.toFlat()).root();
  const elements = r.getP(texts.length);
  return {
    fields: texts.map((_, i) => r.getText(i)),
    elements: texts.map((_, i) => elements.listGetText(i)),
  };
}

function expectSameAsDecoder(texts: Uint8Array[]): void {
  const want = texts.map((bytes) => decoder.decode(bytes));
  const { fields, elements } = readBack(texts);
  expect(fields).toEqual(want);
  expect(elements).toEqual(want);
}

describe("texts of the reader", () => {
  test("ASCII of every length", () => {
    expectSameAsDecoder(Array.from({ length: 71 }, (_, n) => ascii(n)));
  });

  test("every ASCII code, NUL included", () => {
    expectSameAsDecoder(Array.from({ length: 128 }, (_, code) => Uint8Array.of(0x61, code, 0x62)));
  });

  test("a letter of two, three or four bytes at every place", () => {
    for (const letter of ["é", "語", "🐢"]) {
      const patch = [...encoder.encode(letter)];
      for (let n = patch.length; n <= 33; n++) {
        const bytes = ascii(n);
        expectSameAsDecoder(
          Array.from({ length: n - patch.length + 1 }, (_, at) => patched(bytes, at, patch)),
        );
      }
    }
  });

  test("a byte that is not UTF-8 at every place", () => {
    for (const bad of [0x80, 0xc0, 0xe2, 0xf8, 0xff]) {
      for (let n = 1; n <= 33; n++) {
        const bytes = ascii(n);
        expectSameAsDecoder(Array.from({ length: n }, (_, at) => patched(bytes, at, [bad])));
      }
    }
  });

  test("a byte order mark stays in the text", () => {
    const bom = [0xef, 0xbb, 0xbf];
    expectSameAsDecoder([3, 4, 11, 24, 40].map((n) => patched(ascii(n), 0, bom)));
    expect(readBack([Uint8Array.of(...bom, 0x61)]).fields).toEqual(["\ufeffa"]);
  });

  test("a text that ends where its buffer ends", () => {
    for (let n = 0; n <= 33; n++) {
      const buffer = ascii(n + 5);
      expect(decodeUtf8(buffer, 5, n + 5)).toBe(decoder.decode(buffer.subarray(5)));
    }
  });
});

/** The words that `write` adds behind the root pointer and its slot, on an arena full of ones. */
function written(write: (root: StructBuilder) => void): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(0, 1);
  const from = b.segmentWords(0) * 8;
  b.segBytes(0).fill(0xff, from);
  write(root);
  return b.segmentData(0).slice(from);
}

/** `bytes` and zeros up to a whole number of words. */
function padded(bytes: Uint8Array): Uint8Array {
  const words = new Uint8Array(Math.ceil(bytes.length / 8) * 8);
  words.set(bytes);
  return words;
}

describe("texts and data of the builder", () => {
  test("setText stores the bytes of TextEncoder, a NUL and zeros", () => {
    const texts = [
      ...Array.from({ length: 71 }, (_, n) => decoder.decode(ascii(n))),
      ...Array.from({ length: 128 }, (_, code) => `a${String.fromCharCode(code)}b`),
      ...Array.from({ length: 20 }, (_, at) => `${"x".repeat(at)}é${"y".repeat(19 - at)}`),
      "語",
      "🐢 and 🐢",
      "\ufeffa",
      "\ud800",
      "a\udc00b",
      `${"z".repeat(63)}é`,
      "é".repeat(64),
    ];
    for (const text of texts) {
      const bytes = encoder.encode(text);
      const withNul = new Uint8Array(bytes.length + 1);
      withNul.set(bytes);
      expect(written((root) => root.setText(0, text))).toEqual(padded(withNul));
      expect(written((root) => root.setTextBytes(0, bytes))).toEqual(padded(withNul));
    }
  });

  test("setData stores the bytes and zeros", () => {
    for (let n = 0; n <= 33; n++) {
      expect(written((root) => root.setData(0, ascii(n)))).toEqual(padded(ascii(n)));
    }
  });

  test("initPrimList stores the items it is given and zeros", () => {
    for (let n = 1; n <= 33; n++) {
      const zeros = padded(new Uint8Array(n));
      expect(written((root) => root.initPrimList(0, ElemSize.Byte, n, 1))).toEqual(zeros);
      // More items than the list has, and fewer.
      expect(written((root) => root.initPrimList(0, ElemSize.Byte, n, 1, ascii(n + 9)))).toEqual(
        padded(ascii(n)),
      );
      const few = zeros.slice();
      few.set(ascii(n >> 1));
      expect(written((root) => root.initPrimList(0, ElemSize.Byte, n, 1, ascii(n >> 1)))).toEqual(few);
    }
  });
});
