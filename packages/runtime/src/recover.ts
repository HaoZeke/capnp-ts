/**
 * The `copyPointer` form of the read errors that capnp-C++ 1.6.1 reports
 * through its exception callback while it copies a message.
 */

import type { RecoverableReadError } from "./message.ts";

/** Source line of each `copyPointer` check, by the first match in its text. */
const COPY_ERROR_LINES: readonly (readonly [string, string])[] = [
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
  ["canonical message with a capability", "layout.c++:2086"],
  ["traversal limit", "arena.c++:153"],
];

/**
 * Checks that only the copy makes, reported with their own text and line:
 * the amplified list checks and the nesting limit of a list in
 * `copyPointer`, and the nesting limit of `getStructElement`.
 */
const COPY_ONLY_LINES: ReadonlySet<string> = new Set([
  "capnp/layout.c++:2000",
  "capnp/layout.c++:2033",
  "capnp/layout.c++:2062",
  "capnp/layout.c++:3165",
]);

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
  [/^Unknown pointer type\.$/, "expected src->isCapability(); Unknown pointer type."],
  [
    /^expected nestingLimit > 0 \[0 > 0\]; Message is too deeply-nested\.$/,
    "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.",
  ],
];

function copyErrorLocation(description: string): string {
  for (const [needle, line] of COPY_ERROR_LINES) {
    if (description.includes(needle)) return `capnp/${line}`;
  }
  return "capnp/layout.c++";
}

/**
 * The error `copyPointer` reports for a pointer that `totalSize` reported as
 * `error`. Binary output copies without running `totalSize` first.
 */
export function copyPointerError(error: RecoverableReadError): RecoverableReadError {
  if (COPY_ONLY_LINES.has(error.location)) return error;
  let description = error.description;
  for (const [from, to] of COPY_POINTER_TEXT) {
    if (from.test(description)) {
      description = description.replace(from, to);
      break;
    }
  }
  return { description, location: copyErrorLocation(description) };
}
