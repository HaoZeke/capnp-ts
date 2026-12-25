/**
 * A reader follows a list once, however often a caller asks for the list. The
 * `...At` functions of a generated module ask for it at every element.
 */
import { describe, expect, test } from "bun:test";
import { CapnpError, Message, MessageBuilder, type Ptr } from "../src/index.ts";

/** A root with one list of one-word structs for each count. Element `i` of list `slot` holds `1e6 * slot + i`. */
function lists(counts: number[], firstWords?: number): Uint8Array {
  const builder = new MessageBuilder({ firstWords });
  const root = builder.initRoot(0, counts.length);
  counts.forEach((count, slot) => {
    let item = root.initList(slot, count, 1, 0);
    for (let i = 0; i < count; i++) {
      item.setU32(0, 1e6 * slot + i);
      item = item.nextElement();
    }
  });
  return builder.toFlat();
}

/** The body of a generated `...At` function, and a read of the element. */
function valueAt(root: Ptr, slot: number, index: number): number {
  return root.readListPointer(slot).listGetStruct(index).getU32(0);
}

/** Words that `run` takes from the traversal limit. */
function spent(message: Message, run: () => void): number {
  const before = message.remainingTraversal();
  run();
  return before - message.remainingTraversal();
}

describe("lists that a reader holds on to", () => {
  test("a loop over a long list spends its words once", () => {
    // At each step anew they would be 5000 * 5001 words, past the limit of 8 Mi.
    // One segment holds them all, so that no landing pad is charged.
    const message = Message.fromFlat(lists([5000], 8192));
    const root = message.root();
    let sum = 0;
    const words = spent(message, () => {
      for (let i = 0; i < root.readListPointer(0).listLen(); i++) sum += valueAt(root, 0, i);
    });
    expect(sum).toBe((4999 * 5000) / 2);
    expect(words).toBe(1 + 5000);
  });

  test("two lists read in turns are each followed once", () => {
    const message = Message.fromFlat(lists([300, 200]));
    const root = message.root();
    const words = spent(message, () => {
      for (let i = 0; i < 200; i++) {
        expect(valueAt(root, 0, i)).toBe(i);
        expect(valueAt(root, 1, i)).toBe(1e6 + i);
      }
    });
    expect(words).toBe(301 + 201);
  });

  test("a list in another segment is followed once, with its landing pad", () => {
    const message = Message.fromFlat(lists([4], 1));
    expect(message.segmentCount).toBeGreaterThan(1);
    const root = message.root();
    const first = spent(message, () => valueAt(root, 0, 3));
    expect(first).toBeGreaterThan(5);
    expect(spent(message, () => valueAt(root, 0, 2))).toBe(0);
    expect(valueAt(root, 0, 3)).toBe(3);
  });

  test("another reader of the same struct spends the words again", () => {
    const message = Message.fromFlat(lists([10]));
    const words = spent(message, () => {
      valueAt(message.root(), 0, 1);
      valueAt(message.root(), 0, 1);
    });
    // Two words for each root and one for its pointer section, eleven for each list.
    expect(words).toBe(2 * (2 + 1 + 11));
  });

  test("a slot that gets another list while the message is built is read anew", () => {
    const builder = new MessageBuilder();
    const built = builder.initRoot(0, 1);
    const root = Message.fromSegments([builder.segBytes(0)]).root();
    const fallback = Message.fromFlat(lists([3])).root().readListPointer(0);

    expect(root.readListPointer(0).isNull).toBe(true);
    expect(root.readListPointer(0, fallback).listLen()).toBe(3);

    built.initList(0, 1, 1, 0).setU32(0, 1);
    expect(root.readListPointer(0, fallback).listLen()).toBe(1);
    expect(valueAt(root, 0, 0)).toBe(1);

    built.initList(0, 2, 1, 0).setU32(0, 7);
    expect(root.readListPointer(0).listLen()).toBe(2);
    expect(valueAt(root, 0, 0)).toBe(7);

    built.clearPointer(0);
    expect(root.readListPointer(0).isNull).toBe(true);
    expect(root.readListPointer(0, fallback).listLen()).toBe(3);
  });

  test("a read that fails is not held", () => {
    const tight = Message.fromFlat(lists([50]), { traversalWords: 20 });
    const root = tight.root();
    for (let i = 0; i < 2; i++) {
      try {
        root.readListPointer(0);
        throw new Error("expected TRAVERSAL");
      } catch (err) {
        expect(err).toBeInstanceOf(CapnpError);
        expect((err as CapnpError).code).toBe("TRAVERSAL");
      }
    }
  });
});
