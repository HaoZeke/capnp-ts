/**
 * Raw Text bytes inside JavaScript strings, for byte-exact CLI output.
 *
 * Text may hold bytes that are not valid UTF-8, which a JavaScript string
 * cannot carry. Such a byte b is held as the lone surrogate U+DC00 + b,
 * which valid UTF-8 never decodes to, and is written back as the single
 * byte b by `rawStringToBytes`.
 */

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** Length of the shortest-form UTF-8 sequence at `i`, or 0 when it is invalid. */
export function validUtf8SeqLen(bytes: Uint8Array, i: number): number {
  const b0 = bytes[i]!;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    return i + 1 < bytes.length && (bytes[i + 1]! & 0xc0) === 0x80 ? 2 : 0;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (i + 2 >= bytes.length) return 0;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    if ((b2 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xe0) return b1 >= 0xa0 && b1 <= 0xbf ? 3 : 0;
    if (b0 === 0xed) return b1 >= 0x80 && b1 <= 0x9f ? 3 : 0;
    return (b1 & 0xc0) === 0x80 ? 3 : 0;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (i + 3 >= bytes.length) return 0;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    const b3 = bytes[i + 3]!;
    if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xf0) return b1 >= 0x90 && b1 <= 0xbf ? 4 : 0;
    if (b0 === 0xf4) return b1 >= 0x80 && b1 <= 0x8f ? 4 : 0;
    return (b1 & 0xc0) === 0x80 ? 4 : 0;
  }
  return 0;
}

/** Decode Text bytes, holding each byte outside valid UTF-8 as a sentinel. */
export function rawTextToString(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i++;
      continue;
    }
    const seqLen = validUtf8SeqLen(bytes, i);
    if (seqLen > 0) {
      out += UTF8_DEC.decode(bytes.subarray(i, i + seqLen));
      i += seqLen;
      continue;
    }
    out += String.fromCharCode(0xdc00 + b);
    i++;
  }
  return out;
}

/**
 * A lone U+DC00..U+DCFF. A trail surrogate of a real pair is not one.
 * The pair is read at its high surrogate.
 */
function isLoneByteSentinel(text: string, i: number, code: number): boolean {
  if (code < 0xdc00 || code > 0xdcff) return false;
  if (i === 0) return true;
  const prev = text.charCodeAt(i - 1);
  return prev < 0xd800 || prev > 0xdbff;
}

/** True when `rawStringToBytes` must keep a raw byte that is not UTF-8. */
export function rawStringHasByteSentinel(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isLoneByteSentinel(text, i, text.charCodeAt(i))) return true;
  }
  return false;
}

/**
 * UTF-8 encode `text`, writing each sentinel back as its raw byte.
 * A string with every code unit below U+D800 is encoded once. An unpaired
 * surrogate that is not a sentinel is written as U+FFFD, 3 bytes, as before.
 */
export function rawStringToBytes(text: string): Uint8Array {
  const n = text.length;
  let exotic = false;
  for (let i = 0; i < n; i++) {
    if (text.charCodeAt(i) >= 0xd800) {
      exotic = true;
      break;
    }
  }
  if (!exotic) return UTF8_ENC.encode(text);

  const chunks: Uint8Array[] = [];
  let total = 0;
  let start = 0;
  for (let i = 0; i < n; i++) {
    const code = text.charCodeAt(i);
    if (code < 0xd800) continue;
    if (isLoneByteSentinel(text, i, code)) {
      if (i > start) {
        const chunk = UTF8_ENC.encode(text.slice(start, i));
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      chunks.push(Uint8Array.of(code - 0xdc00));
      total += 1;
      start = i + 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < n ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
    }
    // An unpaired surrogate is written by `TextEncoder` as U+FFFD, 3 bytes, as the old encoder did.
    // A code unit at or above U+E000 is written as itself, as the old encoder did.
    const cp = text.codePointAt(i)!;
    const chunk = UTF8_ENC.encode(String.fromCodePoint(cp));
    if (i > start) {
      const prev = UTF8_ENC.encode(text.slice(start, i));
      chunks.push(prev);
      total += prev.byteLength;
    }
    chunks.push(chunk);
    total += chunk.byteLength;
    if (cp > 0xffff) i++;
    start = i + 1;
  }
  if (chunks.length === 0) return UTF8_ENC.encode(text);
  if (start < n) {
    const chunk = UTF8_ENC.encode(text.slice(start));
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

/** Byte length of `rawStringToBytes(text)`. */
export function rawStringByteLength(text: string): number {
  let size = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isLoneByteSentinel(text, i, code)) {
      size += 1;
      continue;
    }
    if (code < 0x80) {
      size += 1;
    } else if (code < 0x800) {
      size += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        size += 4;
        i++;
      } else {
        size += UTF8_ENC.encode(String.fromCodePoint(code)).byteLength;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      size += UTF8_ENC.encode(String.fromCodePoint(code)).byteLength;
    } else {
      size += 3;
    }
  }
  return size;
}
