/**
 * capnp 1.6.1 keeps no state of a `totalSize` or `canonicalize` walk outside
 * the reader it walks, so a read of another message from an error callback
 * reads as it does outside the callback.
 */
import { describe, expect, test } from "bun:test";
import { Message, canonicalize, totalSize } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

// Root struct with 1 pointer to a struct past the end of the segment.
const OUT_OF_BOUNDS = "00000000000001000400000001000000";
// Root struct with 1 data word and a capability pointer, and no cap table.
const CAPABILITY = "000000000100010011000000000000000300000000000000";
// Root struct with 1 pointer to a list of 1 struct that holds a text pointer.
const DEEP = "0000000000000100010000000f0000000400000000000100010000001a0000006869000000000000";

function outcome(read: () => unknown): string {
  try {
    read();
    return "value";
  } catch (e) {
    return `throws ${(e as { code?: string }).code}`;
  }
}

function copyRead(): string {
  const other = Message.fromSegments([bytes(OUT_OF_BOUNDS)]);
  other.onRecoverable = () => {};
  return outcome(() => other.root("struct").getP(0, "copy"));
}

function strictCanonicalize(): string {
  return outcome(() => canonicalize(Message.fromSegments([bytes(DEEP)], { depthLimit: 2 })));
}

describe("a read of another message from an onRecoverable callback", () => {
  const walks: [string, string, (m: Message) => unknown][] = [
    ["totalSize", OUT_OF_BOUNDS, (m) => totalSize(m.root("struct"))],
    ["canonicalize", OUT_OF_BOUNDS, (m) => canonicalize(m)],
    ["the copy of canonicalize", CAPABILITY, (m) => canonicalize(m)],
  ];
  const reads: [string, () => string][] = [
    ["a copy read", copyRead],
    ["a strict canonicalize", strictCanonicalize],
  ];

  for (const [walkName, hex, walk] of walks) {
    for (const [readName, read] of reads) {
      test(`${readName} during ${walkName} reads as outside it`, () => {
        const outside = read();
        const inside: string[] = [];
        const msg = Message.fromSegments([bytes(hex)]);
        msg.onRecoverable = () => void inside.push(read());
        outcome(() => walk(msg));
        expect(inside.length).toBeGreaterThan(0);
        expect(inside).toEqual(inside.map(() => outside));
      });
    }
  }
});
