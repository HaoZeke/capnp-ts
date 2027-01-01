/**
 * Checks for the read limit options. Each limit is `Infinity` for no limit or
 * a whole number. A word or segment count is 0 or more, up to
 * `Number.MAX_SAFE_INTEGER`. `depthLimit` is a C++ `int`, so a value of 0 or
 * less is accepted and fails the first nested read. `undefined` and `null`
 * both mean the default. Any other value, such as `NaN`, `-Infinity`, a
 * negative count or a fraction, throws `CapnpError("ARG")` before anything is
 * read.
 */
import { CapnpError } from "./kinds.ts";

const INT_MIN = -0x8000_0000;
const INT_MAX = 0x7fff_ffff;

/** A word or segment count: `Infinity`, or a whole number from 0 to `Number.MAX_SAFE_INTEGER`. */
export function checkCountLimit(name: string, value: number | null | undefined): void {
  if (value == null || value === Infinity) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CapnpError("ARG", `${name} must be Infinity or a whole number, 0 or more`);
  }
}

/** A nesting limit: `Infinity`, or a whole number in the range of a C++ `int`. */
export function checkDepthLimit(value: number | null | undefined): void {
  if (value == null || value === Infinity) return;
  if (!Number.isInteger(value) || value < INT_MIN || value > INT_MAX) {
    throw new CapnpError(
      "ARG",
      `depthLimit must be Infinity or a whole number from ${INT_MIN} to ${INT_MAX}`,
    );
  }
}

const CYCLES = "Message is too deeply-nested or contains cycles.  See capnp::ReaderOptions.";
const NESTED = "Message is too deeply-nested.";

/**
 * The C++ text for a read past the nesting limit. `remaining` is the C++
 * `nestingLimit` at the failed read: the limit less the depth reached. The
 * `totalSize` and copy walks use the shorter text.
 */
export function nestingLimitMessage(remaining: number, short = false): string {
  return `expected nestingLimit > 0 [${remaining} > 0]; ${short ? NESTED : CYCLES}`;
}
