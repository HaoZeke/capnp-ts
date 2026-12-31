/**
 * Reads charge the traversal budget and check the nesting limit in the order
 * Cap'n Proto C++ 1.6.1 does. Expected values were printed by
 * message-size-oracle.c++ linked against capnp 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { Message } from "../src/index.ts";

function bytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function outcome(msg: Message, read: () => unknown): string {
  try {
    read();
    return `ok [left ${msg.remainingTraversal()}]`;
  } catch (e) {
    return `error ${(e as Error).message} [left ${msg.remainingTraversal()}]`;
  }
}

// Root struct of 1 data word and 1 pointer to a 3 byte list.
const SMALL = "00000000010001008877665544332211010000001a0000000102030000000000";
const TRAVERSAL = "error Exceeded message traversal limit.  See capnp::ReaderOptions.";

describe("root pointer charge", () => {
  test("the root pointer and the root struct are charged 1 word each", () => {
    const msg = Message.fromSegments([bytes(SMALL)], { traversalWords: 5 });
    expect(outcome(msg, () => msg.root())).toBe("ok [left 1]");
    expect(outcome(msg, () => msg.root())).toBe(`${TRAVERSAL} [left 0]`);
  });
});
