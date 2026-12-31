/**
 * Reads of the copy path, recorded while `canonicalize` walks a copy that
 * exceeds the traversal budget a second time. A positive entry is a charge of
 * `copyPointer`, a negative entry is words that `totalSize` gives back before
 * the copy starts. Null outside that walk. Not exported from the package.
 */
export const copyReadLog: { reads: number[] | null } = { reads: null };

/**
 * True while `totalSize` or `targetSize` walks a message with `onRecoverable`
 * set. The copy reads of that walk then report a malformed pointer and count
 * it as null, as C++ `WireHelpers::totalSize` does. Not exported from the
 * package.
 */
export const sizeWalkState: { recovering: boolean } = { recovering: false };
