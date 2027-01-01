import type { Message, Ptr, RecoverableReadError } from "./message.ts";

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

/** Messages that `withCopyOnly` has set `copyOnly` on, innermost last. */
const copyOnlyMessages: Message[] = [];

/**
 * Run `read` with `copyOnly` set on `m`, so that it reads as C++
 * `copyPointer` alone reads: a far pad is charged once, and the nesting
 * limit is checked after the far hop.
 */
export function withCopyOnly<T>(m: Message, read: () => T): T {
  const prev = m.copyOnly;
  m.copyOnly = true;
  copyOnlyMessages.push(m);
  try {
    return read();
  } finally {
    copyOnlyMessages.pop();
    m.copyOnly = prev;
  }
}

/** Number of `callRecoverable` calls so far, so a read can tell whether it recovered. */
export const recoveries = { count: 0 };

/**
 * Null pointers that stand for the default reader C++ reads after a recovered
 * error. C++ `setStruct` and `setList` copy that reader as an empty struct or
 * list, where a null pointer in the message copies as null.
 */
const recoveredDefaults = new WeakSet<Ptr>();

/** Mark the fresh null pointer `p` as a recovered default and return it. */
export function markRecoveredDefault(p: Ptr): Ptr {
  recoveredDefaults.add(p);
  return p;
}

/** Whether `p` is a null pointer that a recovered read gave back. */
export function isRecoveredDefault(p: Ptr): boolean {
  return recoveredDefaults.has(p);
}

/**
 * Call an `onRecoverable` handler with the state above set aside, so that
 * reads of the same or another message inside the handler read as they do
 * outside it.
 */
export function callRecoverable(
  handler: (error: RecoverableReadError) => void,
  error: RecoverableReadError,
): void {
  recoveries.count++;
  const recovering = sizeWalkState.recovering;
  const reads = copyReadLog.reads;
  const copying = copyOnlyMessages.filter((m) => m.copyOnly);
  sizeWalkState.recovering = false;
  copyReadLog.reads = null;
  for (const m of copying) m.copyOnly = false;
  try {
    handler(error);
  } finally {
    sizeWalkState.recovering = recovering;
    copyReadLog.reads = reads;
    for (const m of copying) m.copyOnly = true;
  }
}

/**
 * Pointer `index` of the struct or pointer list `parent`, read for a copy of
 * a message with `onRecoverable` set: a malformed pointer is reported with
 * the C++ `totalSize` text and reads as null.
 */
export function readCopyChild(parent: Ptr, index: number, fromList: boolean): Ptr {
  return recoveringCopyRead(() => (fromList ? parent.listGetP(index, "copy") : parent.getP(index, "copy")));
}

/**
 * `readCopyChild` with `copyOnly` set on the parent's message, as
 * `withCopyOnly` sets it, for the per-pointer reads of a recovering deep copy.
 */
export function readCopyOnlyChild(parent: Ptr, index: number, fromList: boolean): Ptr {
  const m = parent.msg;
  const prev = m.copyOnly;
  const recovering = sizeWalkState.recovering;
  m.copyOnly = true;
  sizeWalkState.recovering = true;
  copyOnlyMessages.push(m);
  try {
    return fromList ? parent.listGetP(index, "copy") : parent.getP(index, "copy");
  } finally {
    copyOnlyMessages.pop();
    sizeWalkState.recovering = recovering;
    m.copyOnly = prev;
  }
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
