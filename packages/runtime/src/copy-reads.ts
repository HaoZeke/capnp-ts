import type { Ptr } from "./message.ts";

/**
 * Reads of the copy path, recorded while `canonicalize` walks a copy that
 * exceeds the traversal budget a second time. A positive entry is a charge of
 * `copyPointer`, a negative entry is words that `totalSize` gives back before
 * the copy starts. Null outside that walk. Not exported from the package.
 */
export const copyReadLog: { reads: number[] | null } = { reads: null };

/**
 * True while `totalSize` or `targetSize` walks a message with `onRecoverable`
 * set, or while `readCopyChild` reads. The copy reads then report a malformed
 * pointer and count it as null, as C++ `WireHelpers::totalSize` and
 * `copyPointer` do. Not exported from the package.
 */
export const sizeWalkState: { recovering: boolean } = { recovering: false };

/**
 * Pointer `index` of the struct or pointer list `parent`, read for a copy of
 * a message with `onRecoverable` set: a malformed pointer is reported with
 * the C++ `totalSize` text and reads as null.
 */
export function readCopyChild(parent: Ptr, index: number, fromList: boolean): Ptr {
  return recoveringCopyRead(() => (fromList ? parent.listGetP(index, "copy") : parent.getP(index, "copy")));
}

/** Run `read`, a copy read of one pointer, as `readCopyChild` runs its read. */
export function recoveringCopyRead(read: () => Ptr): Ptr {
  const recovering = sizeWalkState.recovering;
  sizeWalkState.recovering = true;
  try {
    return read();
  } finally {
    sizeWalkState.recovering = recovering;
  }
}
