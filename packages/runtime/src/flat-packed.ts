/**
 * Input of `capnp convert flat-packed:...`. The tool sizes the whole input
 * with `computeUnpackedSizeInWords`, then reads that many words through one
 * `PackedInputStream` read. There is no segment table, so no stream frame
 * rule applies, and runs may cross any word.
 */
import { CapnpError, WORD_BYTES } from "./kinds.ts";

function invalid(check: string): CapnpError {
  return new CapnpError("PACKED", `expected ${check}; invalid packed data`);
}

function popCount(tag: number): number {
  let n = 0;
  for (let bits = tag; bits !== 0; bits &= bits - 1) n++;
  return n;
}

/**
 * Words that `computeUnpackedSizeInWords` gives for `input`, with its checks.
 * Its first check counts the tag against the payload, so a payload one byte
 * short passes here and fails in the read.
 */
function unpackedWords(input: Uint8Array): number {
  const end = input.length;
  let ptr = 0;
  let total = 0;
  while (ptr < end) {
    const tag = input[ptr]!;
    const count = popCount(tag);
    total++;
    if (end - ptr < count) throw invalid(`end - ptr >= count [${end - ptr} >= ${count}]`);
    ptr += count + 1;
    if (tag === 0) {
      if (ptr >= end) throw invalid("ptr < end");
      total += input[ptr++]!;
    } else if (tag === 0xff) {
      if (ptr >= end) throw invalid("ptr < end");
      const words = input[ptr++]!;
      total += words;
      const bytes = words * WORD_BYTES;
      if (end - ptr < bytes) throw invalid(`end - ptr >= bytes [${end - ptr} >= ${bytes}]`);
      ptr += bytes;
    }
  }
  return total;
}

/** The words of flat-packed `input`, as `capnp convert` reads them. */
export function readFlatPackedWords(input: Uint8Array, maxWords: number): Uint8Array {
  const words = unpackedWords(input);
  if (words > maxWords) throw new CapnpError("PACKED", "expanded size exceeds word cap");
  const out = new Uint8Array(words * WORD_BYTES);
  let pos = 0;
  let at = 0;
  while (pos < input.length) {
    const tag = input[pos++]!;
    for (let bit = 0; bit < 8; bit++) {
      if ((tag & (1 << bit)) === 0) continue;
      if (pos >= input.length) throw new CapnpError("PACKED", "Premature EOF");
      out[at + bit] = input[pos++]!;
    }
    at += WORD_BYTES;
    if (tag === 0) {
      at += input[pos++]! * WORD_BYTES;
    } else if (tag === 0xff) {
      const bytes = input[pos++]! * WORD_BYTES;
      out.set(input.subarray(pos, pos + bytes), at);
      pos += bytes;
      at += bytes;
    }
  }
  return out;
}
