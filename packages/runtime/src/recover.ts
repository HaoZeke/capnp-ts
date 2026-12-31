/**
 * Read errors that capnp-C++ 1.6.1 reports through its exception callback and
 * then recovers from, with the source location capnp prints for each.
 */

import { CapnpError } from "./kinds.ts";
import type { Message, RecoverableReadError } from "./message.ts";

/** Codes of the read errors that capnp-C++ reports through its exception callback. */
const RECOVERABLE_READ_CODES: ReadonlySet<string> = new Set([
  "BOUNDS",
  "SEGMENT",
  "KIND",
  "SCHEMA",
  "DEPTH",
  "TRAVERSAL",
  "TEXT",
]);

/**
 * Which capnp-C++ 1.6.1 walk a recovered error belongs to: `totalSize`,
 * which flat output and `canonicalize` run before they copy, or
 * `copyPointer`, which binary output runs alone. Typed reads report their
 * own errors through `Message.recoverMismatch`.
 */
export type ReadErrorPath = "size" | "copy";

/** Source line of the check that produces a description, by its first match. */
const READ_ERROR_LINES: Readonly<Record<ReadErrorPath, readonly (readonly [string, string])[]>> = {
  size: [
    ["far pointer to unknown segment", "layout.c++:580"],
    ["out-of-bounds far pointer", "layout.c++:587"],
    ["double-far pointer to unknown segment", "layout.c++:606"],
    ["Second word of double-far pad", "layout.c++:610"],
    ["too deeply-nested", "layout.c++:786"],
    ["out-of-bounds struct pointer", "layout.c++:800"],
    ["boundsCheck(segment, ptr, totalWords)", "layout.c++:827"],
    ["count * WORDS_PER_POINTER", "layout.c++:838"],
    ["POINTER_SIZE_IN_WORDS); Message contained out-of-bounds list pointer", "layout.c++:854"],
    ["non-STRUCT inline composite", "layout.c++:863"],
    ["elements overran size", "layout.c++:870"],
    ["Unexpected FAR pointer", "layout.c++:901"],
    ["Unknown pointer type", "layout.c++:909"],
    ["invalid capability pointer", "layout.c++:2097"],
    ["traversal limit", "arena.c++:153"],
  ],
  copy: [
    ["far pointer to unknown segment", "layout.c++:580"],
    ["out-of-bounds far pointer", "layout.c++:587"],
    ["double-far pointer to unknown segment", "layout.c++:606"],
    ["Second word of double-far pad", "layout.c++:610"],
    ["too deeply-nested", "layout.c++:1979"],
    ["out-of-bounds struct pointer", "layout.c++:1984"],
    ["POINTER_SIZE_IN_WORDS); Message contains out-of-bounds list pointer", "layout.c++:2009"],
    ["INLINE_COMPOSITE lists of non-STRUCT type", "layout.c++:2017"],
    ["elements overrun its word count", "layout.c++:2025"],
    ["out-of-bounds list pointer", "layout.c++:2053"],
    ["Unexpected FAR pointer", "layout.c++:2076"],
    ["Unknown pointer type", "layout.c++:2081"],
    ["invalid capability pointer", "layout.c++:2097"],
    ["traversal limit", "arena.c++:153"],
  ],
};

/** The `totalSize` texts that `copyPointer` words differently, and the `copyPointer` text. */
const COPY_POINTER_TEXT: readonly (readonly [RegExp, string])[] = [
  [
    /^expected boundsCheck\(segment, ptr, ref->structRef\.wordSize\(\)\);/,
    "expected boundsCheck(srcSegment, ptr, src->structRef.wordSize());",
  ],
  [
    /^expected boundsCheck\(segment, ptr, (?:totalWords|count \* WORDS_PER_POINTER)\); Message contained/,
    "expected boundsCheck(srcSegment, ptr, wordCount); Message contains",
  ],
  [
    /^expected boundsCheck\(segment, ptr, wordCount \+ POINTER_SIZE_IN_WORDS\); Message contained/,
    "expected boundsCheck(srcSegment, ptr, wordCount + POINTER_SIZE_IN_WORDS); Message contains",
  ],
  [
    /^expected elementTag->kind\(\) == WirePointer::STRUCT \[(\d+) == 0\]; Don't know how to handle non-STRUCT inline composite\.$/,
    "expected tag->kind() == WirePointer::STRUCT [$1 == 0]; INLINE_COMPOSITE lists of non-STRUCT type are not supported.",
  ],
  [
    /^expected actualSize <= wordCount \[(\d+) <= (\d+)\]; Struct list pointer's elements overran size\..*$/,
    "expected wordsPerElement * upgradeBound<uint64_t>(elementCount) <= wordCount [$1 <= $2]; INLINE_COMPOSITE list's elements overrun its word count.",
  ],
  [
    /^expected nestingLimit > 0 \[0 > 0\]; Message is too deeply-nested\.$/,
    "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
  ],
];

function readErrorLocation(description: string, path: ReadErrorPath): string {
  for (const [needle, line] of READ_ERROR_LINES[path]) {
    if (description.includes(needle)) return `capnp/${line}`;
  }
  return "capnp/layout.c++";
}

/**
 * The error `copyPointer` reports for a pointer that `totalSize` reported as
 * `error`. Binary output copies without running `totalSize` first.
 */
export function copyPointerError(error: RecoverableReadError): RecoverableReadError {
  let description = error.description;
  for (const [from, to] of COPY_POINTER_TEXT) {
    if (from.test(description)) {
      description = description.replace(from, to);
      break;
    }
  }
  return { description, location: readErrorLocation(description, "copy") };
}

/**
 * Report `err` through `m.onRecoverable` when it is a read error capnp-C++
 * recovers from, after which the caller reads the C++ fallback. Returns false,
 * and reports nothing, when there is no handler or `err` is another error.
 */
export function recoverReadError(
  m: Message,
  err: unknown,
  path: ReadErrorPath,
): boolean {
  if (
    m.onRecoverable === undefined ||
    !(err instanceof CapnpError) ||
    !RECOVERABLE_READ_CODES.has(err.code)
  ) {
    return false;
  }
  m.onRecoverable({ description: err.message, location: readErrorLocation(err.message, path) });
  return true;
}
