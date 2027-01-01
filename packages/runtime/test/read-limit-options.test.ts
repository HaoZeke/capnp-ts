/**
 * Read limit options take `Infinity` for no limit. A word or segment count is
 * otherwise a whole number from 0 to `Number.MAX_SAFE_INTEGER`, and
 * `depthLimit` is a C++ `int`. Any other value throws `CapnpError("ARG")`
 * before the input is read, so a limit can not be turned off by `NaN`.
 */
import { describe, expect, test } from "bun:test";
import {
  CapnpError,
  Message,
  canonicalize,
  messageFromRawSegment,
  pack,
  readPackedFrame,
  readPackedMessage,
  unpack,
} from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function failure(read: () => unknown): string {
  try {
    read();
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    return `${(err as CapnpError).code} ${(err as CapnpError).message}`;
  }
  return "ok";
}

const COUNT_BAD = [NaN, -Infinity, -1, 1.5, 2 ** 53];
const DEPTH_BAD = [NaN, -Infinity, 1.5, 2 ** 31, -(2 ** 31) - 1];
const count = (name: string) => `ARG ${name} must be Infinity or a whole number, 0 or more`;
const DEPTH = "ARG depthLimit must be Infinity or a whole number from -2147483648 to 2147483647";

// Root struct of 1 data word and 1 pointer to a struct of 1 data word.
const SEG = "00000000010001002a0000000000000000000000010000000700000000000000";
// A frame whose segment count wraps, which every flat read rejects.
const BAD_FRAME = bytes("ffffffff00000000");

type Read = (opts: Record<string, number>) => unknown;

const COUNT_READS: [string, string, Read][] = [
  ["fromFlat", "traversalWords", (o) => Message.fromFlat(BAD_FRAME, o)],
  ["fromFlat", "maxSegments", (o) => Message.fromFlat(BAD_FRAME, o)],
  ["viewFlat", "traversalWords", (o) => Message.viewFlat(BAD_FRAME, o)],
  ["viewFlat", "maxSegments", (o) => Message.viewFlat(BAD_FRAME, o)],
  ["fromSegments", "traversalWords", (o) => Message.fromSegments([], o)],
  ["fromSegments", "segmentLimit", (o) => Message.fromSegments([], o)],
  ["messageFromRawSegment", "traversalWords", (o) => messageFromRawSegment(bytes(SEG), o)],
  ["readPackedFrame", "traversalWords", (o) => readPackedFrame(new Uint8Array(0), o)],
  ["readPackedMessage", "traversalWords", (o) => readPackedMessage(new Uint8Array(0), o)],
  ["unpack", "maxWords", (o) => unpack(bytes("ff"), o)],
];

const DEPTH_READS: [string, Read][] = [
  ["fromFlat", (o) => Message.fromFlat(BAD_FRAME, o)],
  ["viewFlat", (o) => Message.viewFlat(BAD_FRAME, o)],
  ["fromSegments", (o) => Message.fromSegments([], o)],
  ["messageFromRawSegment", (o) => messageFromRawSegment(bytes(SEG), o)],
  ["canonicalize", (o) => canonicalize(Message.fromSegments([bytes(SEG)]), o)],
  ["readPackedMessage", (o) => readPackedMessage(new Uint8Array(0), o)],
];

describe("read limit options", () => {
  test("a count that is not Infinity or a whole number of 0 or more throws before reading", () => {
    for (const [, name, read] of COUNT_READS) {
      for (const value of COUNT_BAD) expect(failure(() => read({ [name]: value }))).toBe(count(name));
    }
    for (const value of COUNT_BAD) {
      expect(
        failure(() => canonicalize(Message.fromSegments([bytes(SEG)]), { traversalWords: value })),
      ).toBe(count("traversalWords"));
    }
  });

  test("a nesting limit that is not Infinity or a C++ int throws before reading", () => {
    for (const [, read] of DEPTH_READS) {
      for (const value of DEPTH_BAD) expect(failure(() => read({ depthLimit: value }))).toBe(DEPTH);
    }
  });

  test("Infinity is accepted for each limit as no limit", () => {
    const flat = Message.fromSegments([bytes(SEG)]).copyFlat();
    const unlimited = { traversalWords: Infinity, depthLimit: Infinity };
    for (const msg of [
      Message.fromFlat(flat, { ...unlimited, maxSegments: Infinity }),
      Message.viewFlat(flat, { ...unlimited, maxSegments: Infinity }),
      Message.fromSegments([bytes(SEG)], { ...unlimited, segmentLimit: Infinity }),
      messageFromRawSegment(bytes(SEG), unlimited),
      readPackedMessage(pack(flat), unlimited),
    ]) {
      expect(msg.root().readStructPointer(0).dwords).toBe(1);
      expect(canonicalize(msg, unlimited).byteLength).toBe(32);
    }
    // 2 segments past the default segment limit of 512.
    const many = Array.from({ length: 514 }, (_, i) => bytes(i === 0 ? SEG : ""));
    expect(failure(() => Message.fromSegments(many))).toBe("FRAMING FRAMING");
    expect(Message.fromSegments(many, { segmentLimit: Infinity }).segmentCount).toBe(514);
    expect(unpack(bytes("0000"), { maxWords: Infinity }).byteLength).toBe(8);
  });

  test("null means the default for each limit, like undefined", () => {
    const asNull = (name: string) => ({ [name]: null }) as unknown as Record<string, number>;
    for (const [, name, read] of COUNT_READS) {
      expect(failure(() => read(asNull(name)))).toBe(failure(() => read({})));
    }
    for (const [, read] of DEPTH_READS) {
      expect(failure(() => read(asNull("depthLimit")))).toBe(failure(() => read({})));
    }
    const flat = Message.fromSegments([bytes(SEG)]).copyFlat();
    const nulls = asNull("traversalWords");
    Object.assign(nulls, asNull("depthLimit"), asNull("maxSegments"));
    expect(Message.fromFlat(flat, nulls).root().readStructPointer(0).getU64(0)).toBe(7n);
    expect(readPackedMessage(pack(flat), nulls).root().getU64(0)).toBe(42n);
    expect(readPackedFrame(pack(flat), asNull("offset")).end).toBe(pack(flat).byteLength);
    expect(unpack(bytes("0000"), asNull("maxWords")).byteLength).toBe(8);
  });

  test("the edges of each range are accepted", () => {
    const flat = Message.fromSegments([bytes(SEG)]).copyFlat();
    expect(Message.fromFlat(flat, { traversalWords: 0, maxSegments: 1 }).segmentCount).toBe(1);
    expect(
      Message.fromFlat(flat, { traversalWords: Number.MAX_SAFE_INTEGER, maxSegments: Number.MAX_SAFE_INTEGER })
        .root()
        .dwords,
    ).toBe(1);
    expect(Message.fromFlat(flat, { depthLimit: 2 ** 31 - 1 }).root().readStructPointer(0).dwords).toBe(1);
    expect(failure(() => Message.fromFlat(flat, { depthLimit: -(2 ** 31) }).root())).toBe(
      "DEPTH expected nestingLimit > 0 [-2147483648 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
    );
    expect(unpack(bytes("0000"), { maxWords: 1 }).byteLength).toBe(8);
  });
});
