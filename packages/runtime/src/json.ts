/**
 * Cap'n Proto JSON codec (models capnp/compat/json.h and json.capnp).
 *
 * Matches C++ JsonCodec defaults (primitive fields emitted under NON_NULL,
 * null pointers omitted, Int64/UInt64 as strings, NaN/Infinity/-Infinity as
 * strings, Data as byte arrays, enums as names, unknown JSON fields ignored
 * unless rejectUnknownFields is enabled) and supports $Json annotations via
 * handleByAnnotation().
 */

import { BuilderPointer, MessageBuilder } from "./builder.ts";
import {
  DynamicEnum,
  DynamicListBuilder,
  DynamicStructBuilder,
  DynamicStructReader,
  DynamicValueBuilder,
  DynamicValueReader,
  DynamicValueType,
  HasMode,
  initDynamicRoot,
} from "./dynamic.ts";
import { CapnpError, DEFAULT_DEPTH_LIMIT, PtrKind, assertCapnp } from "./kinds.ts";
import { checkCountLimit } from "./limits.ts";
import { Message, Ptr, type RecoverableReadError } from "./message.ts";
import {
  EnumSchema,
  ListSchema,
  Schema,
  StructField,
  StructSchema,
  Type,
  TypeKind,
} from "./schema.ts";
import { formatKjFloat64, type PrintableDynamic } from "./text.ts";
import { rawStringByteLength, rawStringToBytes, rawTextToString } from "./utf8.ts";

const EXPECTED_OBJECT_VALUE = {
  description: "Expected object value",
  location: "capnp/compat/json.c++:388",
};
const EXPECTED_LIST_VALUE = {
  description: "Expected list value",
  location: "capnp/compat/json.c++:501",
};
const EXPECTED_ENUM_VALUE = {
  description: "Expected enum value",
  location: "capnp/compat/json.c++:509",
};

export const JSON_NAME_ANNOTATION_ID = 0xfa5b1fd61c2e7c3dn;
export const JSON_FLATTEN_ANNOTATION_ID = 0x82d3e852af0336bfn;
export const JSON_DISCRIMINATOR_ANNOTATION_ID = 0xcfa794e8d19a0162n;
export const JSON_BASE64_ANNOTATION_ID = 0xd7d879450a253e4bn;
export const JSON_HEX_ANNOTATION_ID = 0xf061e22f0ae5c7b5n;
/** `Value` in json.capnp. `handleByAnnotation` writes and reads it as raw JSON. */
export const JSON_VALUE_TYPE_ID = 0xa3fa7845f919dd83n;

const TEXT_DEC = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const UTF8_ENC = new TextEncoder();

function bytesToByteString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

export type JsonAst =
  | { readonly which: "null" }
  | { readonly which: "boolean"; readonly value: boolean }
  | { readonly which: "number"; readonly value: number }
  | {
      readonly which: "string";
      readonly value: string;
      /** Bytes C++ would store for this string when it was parsed from JSON. */
      readonly bytes?: Uint8Array;
    }
  | { readonly which: "array"; readonly value: readonly JsonAst[] }
  | {
      readonly which: "object";
      readonly value: readonly {
        readonly name: string;
        readonly value: JsonAst;
        /** Bytes C++ would store for this name when it was parsed from JSON. */
        readonly nameBytes?: Uint8Array;
      }[];
    }
  | {
      readonly which: "call";
      readonly fn: string;
      readonly params: readonly JsonAst[];
    }
  | { readonly which: "raw"; readonly value: string };

export interface JsonCustomHandler {
  encode(codec: JsonCodec, input: DynamicValueReader, type: Type): JsonAst;
  decode?(
    codec: JsonCodec,
    input: JsonAst,
    type: Type,
    builder: MessageBuilder,
  ): DynamicValueReader;
  decodeStruct?(
    codec: JsonCodec,
    input: JsonAst,
    output: DynamicStructBuilder,
  ): void;
}

export interface JsonCodecOptions {
  prettyPrint?: boolean;
  hasMode?: HasMode;
  /**
   * Most arrays and objects nested in a decoded document (default
   * {@link DEFAULT_DEPTH_LIMIT}). `Infinity` is no limit, and `null` is the
   * default. Any other value that is not a whole number from 0 to
   * `Number.MAX_SAFE_INTEGER` throws `CapnpError("ARG")`.
   */
  maxNestingDepth?: number;
  rejectUnknownFields?: boolean;
  /**
   * Receives recoverable decode errors, as `capnp convert` does via
   * `ParseErrorCatcher`. Decoding continues with the fallback. Without this,
   * the same error is thrown.
   */
  onRecoverable?: (error: RecoverableReadError) => void;
}

/**
 * C++ `JsonCodec` builds each array as a `List(JsonValue)` of 3-word
 * structs, which must fit in one segment along with its tag and a far
 * pointer landing pad.
 */
const SEGMENT_WORD_LIMIT = 2 ** 29 - 1;
function checkJsonArrayLength(n: number): void {
  assertCapnp(
    n * 3 <= SEGMENT_WORD_LIMIT - 1,
    "ALLOC",
    "total size of struct list is larger than max segment size",
  );
  assertCapnp(
    n * 3 + 2 <= SEGMENT_WORD_LIMIT,
    "ALLOC",
    "requested object size exceeds maximum segment size",
  );
}

const HEX_CHARS = "0123456789abcdef";

/**
 * Quote `str` like C++ `JsonCodec::encodeString`. A lone surrogate becomes
 * U+FFFD, except byte sentinels when `keepByteSentinels` is set.
 */
function encodeJsonString(str: string, keepByteSentinels = false): string {
  let out = '"';
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    switch (c) {
      case 0x22:
        out += '\\"';
        break;
      case 0x5c:
        out += "\\\\";
        break;
      case 0x08:
        out += "\\b";
        break;
      case 0x0c:
        out += "\\f";
        break;
      case 0x0a:
        out += "\\n";
        break;
      case 0x0d:
        out += "\\r";
        break;
      case 0x09:
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          out += `\\u00${HEX_CHARS[c >>> 4]}${HEX_CHARS[c & 0x0f]}`;
        } else if (c >= 0xd800 && c <= 0xdfff) {
          if (str.codePointAt(i)! > 0xffff) {
            out += str.slice(i, i + 2);
            i++;
          } else if (keepByteSentinels && c >= 0xdc00 && c <= 0xdcff) {
            out += str[i];
          } else {
            out += "\ufffd";
          }
        } else {
          out += str[i];
        }
    }
  }
  out += '"';
  return out;
}

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i + 2 < bytes.length) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64_ALPHABET[(n >>> 18) & 63]! +
      B64_ALPHABET[(n >>> 12) & 63]! +
      B64_ALPHABET[(n >>> 6) & 63]! +
      B64_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += `${B64_ALPHABET[(n >>> 18) & 63]}${B64_ALPHABET[(n >>> 12) & 63]}==`;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += `${B64_ALPHABET[(n >>> 18) & 63]}${B64_ALPHABET[(n >>> 12) & 63]}${B64_ALPHABET[(n >>> 6) & 63]}=`;
  }
  return out;
}

/**
 * Fragment value from kj 1.6.1 `base64_decode_value`: a sextet, -1 for the
 * whitespace bytes it skips (tab, LF, FF, CR, space), -2 for `=`, -3 otherwise.
 */
function base64Fragment(c: number): number {
  if (c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20) return -1;
  if (c === 0x3d) return -2;
  if (c >= 0x41 && c <= 0x5a) return c - 0x41;
  if (c >= 0x61 && c <= 0x7a) return c - 0x61 + 26;
  if (c >= 0x30 && c <= 0x39) return c - 0x30 + 52;
  if (c === 0x2b) return 62;
  if (c === 0x2f) return 63;
  return -3;
}

/** `kj::decodeBase64`: skip a negative fragment and emit `floor(6k/8)` bytes. */
function packBase64(n: number, at: (i: number) => number): Uint8Array {
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (base64Fragment(at(i)) >= 0) k++;
  }
  const out = new Uint8Array(Math.floor((k * 6) / 8));
  let op = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < n; i++) {
    const frag = base64Fragment(at(i));
    if (frag < 0) continue;
    acc = (acc << 6) | frag;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[op++] = (acc >>> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

/** ASCII code units are the raw bytes. A non-ASCII unit is expanded once. */
export function decodeBase64(input: string): Uint8Array {
  const n = input.length;
  for (let i = 0; i < n; i++) {
    if (input.charCodeAt(i) >= 0x80) {
      const raw = rawStringToBytes(input);
      return packBase64(raw.length, (j) => raw[j]!);
    }
  }
  return packBase64(n, (i) => input.charCodeAt(i));
}

export function encodeHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    out += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

/** Nibble value, or -1 when `kj::tryFromHexDigit` rejects the byte. */
function hexNibble(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

/**
 * `kj::decodeHex`. The result length is `size/2`, so a trailing odd byte is
 * dropped. A rejected nibble is 0. `json.c++` ignores `hadErrors`.
 */
function decodeHexBytes(input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    const hi = hexNibble(input[i * 2]!);
    const lo = hexNibble(input[i * 2 + 1]!);
    let b = 0;
    if (hi >= 0) b = hi << 4;
    if (lo >= 0) b |= lo;
    out[i] = b;
  }
  return out;
}

export function decodeHex(input: string): Uint8Array {
  const n = input.length;
  const out = new Uint8Array(n >>> 1);
  for (let i = 0; i < out.length; i++) {
    const hc = input.charCodeAt(i * 2);
    const lc = input.charCodeAt(i * 2 + 1);
    if (hc >= 0x80 || lc >= 0x80) return decodeHexBytes(rawStringToBytes(input));
    const hi = hexNibble(hc);
    const lo = hexNibble(lc);
    let b = 0;
    if (hi >= 0) b = hi << 4;
    if (lo >= 0) b |= lo;
    out[i] = b;
  }
  if ((n & 1) === 1 && input.charCodeAt(n - 1) >= 0x80) {
    return decodeHexBytes(rawStringToBytes(input));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Strict JSON parser with depth cap (models Parser in json.c++)
// ---------------------------------------------------------------------------

const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** UTF-8 bytes of one UTF-16 code unit, as C++ stores a `\uXXXX` escape. */
function utf8CodeUnit(u: number): number[] {
  if (u < 0x80) return [u];
  if (u < 0x800) return [0xc0 | (u >> 6), 0x80 | (u & 0x3f)];
  return [0xe0 | (u >> 12), 0x80 | ((u >> 6) & 0x3f), 0x80 | (u & 0x3f)];
}

class RawJsonParser {
  private readonly src: string;
  private readonly maxDepth: number;
  private readonly recover?: (error: RecoverableReadError) => boolean;
  private pos = 0;
  private depth = 0;

  constructor(
    src: string,
    maxDepth: number,
    recover?: (error: RecoverableReadError) => boolean,
  ) {
    this.src = src;
    this.maxDepth = maxDepth;
    this.recover = recover;
  }

  private fail(msg: string): never {
    throw new CapnpError("JSON", `${msg} at offset ${this.pos}`);
  }

  private skipWs(): void {
    while (this.pos < this.src.length) {
      const c = this.src.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
        this.pos++;
      } else {
        break;
      }
    }
  }

  parseRoot(): JsonAst {
    const v = this.parseValue();
    this.skipWs();
    if (this.pos < this.src.length && this.src.charCodeAt(this.pos) !== 0) {
      this.fail("unexpected trailing input after JSON value");
    }
    return v;
  }

  private parseValue(): JsonAst {
    this.skipWs();
    if (this.pos >= this.src.length) {
      this.fail("JSON message ends prematurely");
    }
    const ch = this.src[this.pos]!;
    switch (ch) {
      case "n":
        this.expectLiteral("null");
        return { which: "null" };
      case "f":
        this.expectLiteral("false");
        return { which: "boolean", value: false };
      case "t":
        this.expectLiteral("true");
        return { which: "boolean", value: true };
      case '"':
        return { which: "string", ...this.parseString() };
      case "[":
        return this.parseArray();
      case "{":
        return this.parseObject();
      default:
        if (ch === "-" || (ch >= "0" && ch <= "9")) {
          return { which: "number", value: this.parseNumber() };
        }
        this.fail(`unexpected character '${ch}' in JSON`);
    }
  }

  private expectLiteral(lit: string): void {
    if (!this.src.startsWith(lit, this.pos)) {
      this.fail(`expected '${lit}'`);
    }
    this.pos += lit.length;
  }

  private tooDeep(): CapnpError {
    return new CapnpError(
      "DEPTH",
      `expected ++nestingDepth <= maxNestingDepth [${this.depth} <= ${this.maxDepth}]; JSON message nested too deeply.`,
    );
  }

  private parseArray(): JsonAst {
    this.pos++; // '['
    if (++this.depth > this.maxDepth) throw this.tooDeep();
    try {
      const items: JsonAst[] = [];
      this.skipWs();
      if (this.pos < this.src.length && this.src[this.pos] === "]") {
        this.pos++;
        return { which: "array", value: items };
      }
      for (;;) {
        items.push(this.parseValue());
        this.skipWs();
        if (this.pos >= this.src.length) this.fail("unterminated JSON array");
        if (this.src[this.pos] === "]") {
          this.pos++;
          return { which: "array", value: items };
        }
        if (this.src[this.pos] !== ",") {
          this.fail("expected ',' or ']' in JSON array");
        }
        this.pos++;
      }
    } finally {
      this.depth--;
    }
  }

  private parseObject(): JsonAst {
    this.pos++; // '{'
    if (++this.depth > this.maxDepth) throw this.tooDeep();
    try {
      const fields: Array<{ name: string; value: JsonAst; nameBytes: Uint8Array }> = [];
      this.skipWs();
      if (this.pos < this.src.length && this.src[this.pos] === "}") {
        this.pos++;
        return { which: "object", value: fields };
      }
      for (;;) {
        this.skipWs();
        if (this.pos >= this.src.length || this.src[this.pos] !== '"') {
          this.fail("expected quoted property name in JSON object");
        }
        const { value: name, bytes: nameBytes } = this.parseString();
        this.skipWs();
        if (this.pos >= this.src.length || this.src[this.pos] !== ":") {
          this.fail("expected ':' after property name in JSON object");
        }
        this.pos++;
        const value = this.parseValue();
        fields.push({ name, value, nameBytes });
        this.skipWs();
        if (this.pos >= this.src.length) this.fail("unterminated JSON object");
        if (this.src[this.pos] === "}") {
          this.pos++;
          return { which: "object", value: fields };
        }
        if (this.src[this.pos] !== ",") {
          this.fail("expected ',' or '}' in JSON object");
        }
        this.pos++;
      }
    } finally {
      this.depth--;
    }
  }

  /**
   * `src` holds one UTF-8 byte per code unit. Like C++ `JsonCodec`, raw bytes
   * are copied unchanged, raw control characters are allowed, and each
   * `\uXXXX` escape is UTF-8 encoded on its own, so a surrogate pair becomes
   * two three-byte sequences. `value` decodes the same input as JavaScript
   * does, joining surrogate pairs.
   */
  private parseString(): { value: string; bytes: Uint8Array } {
    this.pos++; // '"'
    const bytes: number[] = [];
    let value = "";
    let rawStart = 0;
    const flushRaw = () => {
      if (rawStart < bytes.length) {
        value += TEXT_DEC.decode(Uint8Array.from(bytes.slice(rawStart)));
      }
    };
    const pushEscape = (text: string, encoded: readonly number[]) => {
      flushRaw();
      value += text;
      bytes.push(...encoded);
      rawStart = bytes.length;
    };
    while (this.pos < this.src.length) {
      const code = this.src.charCodeAt(this.pos);
      if (code === 0x22) {
        this.pos++;
        flushRaw();
        return { value, bytes: Uint8Array.from(bytes) };
      }
      if (code === 0) break;
      if (code !== 0x5c) {
        bytes.push(code);
        this.pos++;
        continue;
      }
      this.pos++;
      if (this.pos >= this.src.length) this.fail("unterminated JSON string escape");
      const esc = this.src[this.pos]!;
      const simple = JSON_SIMPLE_ESCAPES[esc];
      if (simple !== undefined) {
        pushEscape(simple, [simple.charCodeAt(0)]);
        this.pos++;
        continue;
      }
      if (esc !== "u") this.fail(`invalid escape '\\${esc}' in JSON string`);
      this.pos++;
      const u1 = this.readHex4();
      if (
        u1 >= 0xd800 &&
        u1 <= 0xdbff &&
        this.pos + 5 < this.src.length &&
        this.src[this.pos] === "\\" &&
        this.src[this.pos + 1] === "u"
      ) {
        const saved = this.pos;
        this.pos += 2;
        const u2 = this.readHex4();
        if (u2 >= 0xdc00 && u2 <= 0xdfff) {
          pushEscape(String.fromCharCode(u1, u2), [...utf8CodeUnit(u1), ...utf8CodeUnit(u2)]);
          continue;
        }
        this.pos = saved;
      }
      pushEscape(String.fromCharCode(u1), utf8CodeUnit(u1));
    }
    this.fail("unterminated JSON string");
  }

  private readHex4(): number {
    if (this.pos + 4 > this.src.length) {
      this.fail("truncated \\uXXXX escape");
    }
    let val = 0;
    for (let i = 0; i < 4; i++) {
      const c = this.src.charCodeAt(this.pos++);
      val <<= 4;
      if (c >= 0x30 && c <= 0x39) val |= c - 0x30;
      else if (c >= 0x41 && c <= 0x46) val |= c - 0x41 + 10;
      else if (c >= 0x61 && c <= 0x66) val |= c - 0x61 + 10;
      else this.fail("invalid hex digit in \\uXXXX escape");
    }
    return val;
  }

  private parseNumber(): number {
    const start = this.pos;
    if (this.src[this.pos] === "-") this.pos++;
    if (this.pos >= this.src.length) this.fail("expected digit after '-'");
    if (this.src[this.pos] === "0") {
      this.pos++;
    } else if (this.src[this.pos]! >= "1" && this.src[this.pos]! <= "9") {
      this.pos++;
      while (
        this.pos < this.src.length &&
        this.src[this.pos]! >= "0" &&
        this.src[this.pos]! <= "9"
      ) {
        this.pos++;
      }
    } else {
      this.fail("invalid JSON number");
    }

    if (this.pos < this.src.length && this.src[this.pos] === ".") {
      this.pos++;
      // C++ consumeWhile(digit) allows zero digits after the decimal point.
      while (
        this.pos < this.src.length &&
        this.src[this.pos]! >= "0" &&
        this.src[this.pos]! <= "9"
      ) {
        this.pos++;
      }
    }

    if (
      this.pos < this.src.length &&
      (this.src[this.pos] === "e" || this.src[this.pos] === "E")
    ) {
      this.pos++;
      if (
        this.pos < this.src.length &&
        (this.src[this.pos] === "+" || this.src[this.pos] === "-")
      ) {
        this.pos++;
      }
      const expStart = this.pos;
      while (
        this.pos < this.src.length &&
        this.src[this.pos]! >= "0" &&
        this.src[this.pos]! <= "9"
      ) {
        this.pos++;
      }
      if (this.pos === expStart) {
        // C++ takes the token without exponent digits and `parseAs<double>` then fails.
        const raw = this.src.slice(start, this.pos);
        if (this.recover?.(kjParseDoubleError(raw)) !== true) this.fail("expected exponent digits");
        return 0;
      }
    }

    const raw = this.src.slice(start, this.pos);
    return Number(raw);
  }
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const UINT64_MAX = (1n << 64n) - 1n;

/** Width of each integer field type, for narrowing a quoted value. */
const INT_BITS: Partial<Record<number, number>> = {
  [TypeKind.Int8]: 8,
  [TypeKind.Int16]: 16,
  [TypeKind.Int32]: 32,
  [TypeKind.Int64]: 64,
  [TypeKind.UInt8]: 8,
  [TypeKind.UInt16]: 16,
  [TypeKind.UInt32]: 32,
  [TypeKind.UInt64]: 64,
};

/** Whitespace that `strtoll` skips in the C locale. */
const C_SPACE = /^[ \t\n\v\f\r]*/;

/**
 * A quoted JSON integer, read like `kj::StringPtr::parseAs<int64_t>` or
 * `parseAs<uint64_t>` in json.c++, or the error that C++ reports for it.
 * Those call `strtoll` or `strtoull` with base 16 when the string starts with
 * `0x`, `0X`, `-0x` or `-0X` and base 10 otherwise, and require the whole
 * string to be read. So C-locale whitespace and one sign may come first,
 * octal is not recognized, and whitespace before a hex prefix makes the
 * string invalid. `strtoull` negates a value after a `-` modulo 2^64, and
 * only a `-` as the first character is refused.
 */
function parseQuotedInteger(raw: string, signed: boolean): bigint | RecoverableReadError {
  const line = signed ? [39, 43, 44] : [61, 65, 66];
  const fail = (check: string, message: string, at: number): RecoverableReadError => ({
    description: `expected ${check}; ${message}; s = ${raw}`,
    location: `kj/string.c++:${at}`,
  });
  if (raw.length === 0) {
    return fail("s != nullptr [ != nullptr]", "String does not contain valid number", line[0]!);
  }
  const afterMinus = raw.startsWith("-") ? 1 : 0;
  const hex = raw[afterMinus] === "0" && (raw[afterMinus + 1] === "x" || raw[afterMinus + 1] === "X");
  let at = C_SPACE.exec(raw)![0].length;
  let neg = false;
  if (raw[at] === "-" || raw[at] === "+") {
    neg = raw[at] === "-";
    at++;
  }
  if (hex && raw[at] === "0" && /^[xX][0-9a-fA-F]/.test(raw.slice(at + 1, at + 3))) at += 2;
  const digits = (hex ? /^[0-9a-fA-F]*/ : /^[0-9]*/).exec(raw.slice(at))![0];
  if (digits.length === 0 || at + digits.length !== raw.length) {
    // `endPtr` is the start of the string when no digit was read. KJ prints it as a C string.
    const rest = digits.length === 0 ? raw : raw.slice(at + digits.length);
    const shown = rest.split("\0", 1)[0]!;
    return fail(`endPtr == s.end() [${shown} == ]`, "String does not contain valid number", line[1]!);
  }
  const mag = BigInt(hex ? `0x${digits}` : digits);
  const erange = fail("errno != ERANGE [34 != 34]", "Value out-of-range", line[2]!);
  if (signed) {
    const value = neg ? -mag : mag;
    return value < INT64_MIN || value > INT64_MAX ? erange : value;
  }
  if (mag > UINT64_MAX) return erange;
  if (raw.startsWith("-")) {
    return fail("s[0] != '-' [- != -]", "Value out-of-range", 69);
  }
  return neg ? (UINT64_MAX + 1n - mag) & UINT64_MAX : mag;
}

const FLOAT64_BUF = new ArrayBuffer(8);
const FLOAT64_VIEW = new DataView(FLOAT64_BUF);

function float64FromBits(bits: bigint): number {
  FLOAT64_VIEW.setBigUint64(0, bits, true);
  return FLOAT64_VIEW.getFloat64(0, true);
}

/**
 * IEEE-754 binary64 conversion for a C99 hex float literal, bit-exact with
 * glibc `strtod()`, which C++ uses to parse JSON floats. There are no loops
 * over the exponent and no intermediate `Number` rounding.
 *
 * Normal results round to nearest, ties to even. For subnormal results
 * glibc first truncates to a 53-bit significand, then shifts it right and
 * rounds again. That second step takes its half bit from the 53-bit value
 * and folds only the bits below the first discarded one into the sticky
 * bit, so the first discarded bit itself is lost. This is not correctly
 * rounded: 0x20000000000003p-1076 is 3/4 ULP above 0x0008000000000000 but
 * parses to it.
 */
function parseHexFloat64(
  negative: boolean,
  intHex: string,
  fracHex: string,
  expStr: string | undefined,
): number {
  const intTrim = intHex.replace(/^0+/, "");
  // A `/0+$/` replace backtracks from every zero, quadratic on long fractions.
  let fracEnd = fracHex.length;
  while (fracEnd > 0 && fracHex.charCodeAt(fracEnd - 1) === 0x30) fracEnd--;
  const fracTrim = fracHex.slice(0, fracEnd);
  let sig: string;
  if (intTrim.length > 0) {
    sig = intTrim + fracTrim;
  } else {
    const fracLead = fracTrim.match(/^0+/)?.[0].length ?? 0;
    sig = fracTrim.slice(fracLead);
    if (sig.length === 0) return negative ? -0 : 0;
  }
  let binExp = -4n * BigInt(fracTrim.length);

  if (expStr !== undefined) {
    const expNeg = expStr.startsWith("-");
    const expDigits = expStr.replace(/^[+-]?0*/, "");
    if (expDigits.length > 15) {
      binExp += expNeg ? -1000000000000000n : 1000000000000000n;
    } else if (expDigits.length > 0) {
      const mag = BigInt(expDigits);
      binExp += expNeg ? -mag : mag;
    }
  }

  const leadingBits = Number.parseInt(sig[0]!, 16).toString(2).length;
  const significantBits = leadingBits + 4 * (sig.length - 1);
  let exponent = binExp + BigInt(significantBits - 1);
  const signBit = negative ? 1n << 63n : 0n;
  const infinity = negative ? -Infinity : Infinity;

  if (exponent > 1023n) return infinity;
  if (exponent < -1075n) return negative ? -0 : 0;

  // m53 holds the leading 53 bits; half is the next bit; sticky is any later one.
  let m53: bigint;
  let half = false;
  let sticky = false;
  if (significantBits <= 53) {
    m53 = BigInt(`0x${sig}`) << BigInt(53 - significantBits);
  } else {
    const prefix = BigInt(`0x${sig.slice(0, 16)}`);
    const below = BigInt(leadingBits + 4 * (Math.min(sig.length, 16) - 1) - 54);
    m53 = prefix >> (below + 1n);
    half = ((prefix >> below) & 1n) === 1n;
    sticky = (prefix & ((1n << below) - 1n)) !== 0n || /[1-9a-fA-F]/.test(sig.slice(16));
  }

  if (exponent >= -1022n) {
    if (half && (sticky || (m53 & 1n) === 1n)) {
      m53 += 1n;
      if (m53 === 1n << 53n) {
        m53 >>= 1n;
        exponent += 1n;
        if (exponent > 1023n) return infinity;
      }
    }
    return float64FromBits(signBit | ((exponent + 1023n) << 52n) | (m53 & ((1n << 52n) - 1n)));
  }

  const shift = -1022n - exponent;
  const q = m53 >> shift;
  const subHalf = ((m53 >> (shift - 1n)) & 1n) === 1n;
  const subSticky = (m53 & ((1n << (shift - 1n)) - 1n)) !== 0n || sticky;
  const rounded = subHalf && (subSticky || (q & 1n) === 1n) ? q + 1n : q;
  return float64FromBits(signBit | rounded);
}

/**
 * Parse a C `nan(tag)` payload like glibc `strtod()` (`strtoull(tag, &endp, 0)`):
 * accept decimal, `0x`/`0X` hex, or `0`-prefixed octal consuming the whole tag,
 * saturate at `UINT64_MAX`, and mask to the 51 quiet-NaN payload bits.
 */
function parseNanPayloadBits(tag: string): bigint {
  if (tag.length === 0) return 0n;
  let val: bigint;
  if (/^0[xX][0-9a-fA-F]+$/.test(tag)) {
    val = BigInt(tag);
  } else if (/^0[0-7]*$/.test(tag)) {
    val = BigInt(`0o${tag}`);
  } else if (/^[1-9][0-9]*$/.test(tag)) {
    val = BigInt(tag);
  } else {
    return 0n;
  }
  const u64Max = 0xffffffffffffffffn;
  return (val > u64Max ? u64Max : val) & 0x0007ffffffffffffn;
}

/** The longest prefix of a string that C `strtod()` converts. */
const STRTOD_PREFIX =
  /^[ \t\n\v\f\r]*[+-]?(?:inf(?:inity)?|nan(?:\([A-Za-z0-9_]*\))?|0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?[0-9]+)?|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?)/i;

/**
 * The error `kj::StringPtr::parseAs<double>()` reports for a string that
 * `strtod()` does not read to the end. Under a catcher C++ then uses 0.
 */
function kjParseDoubleError(raw: string): RecoverableReadError {
  if (raw.length === 0) {
    return {
      description: "expected s != nullptr [ != nullptr]; String does not contain valid number; s = ",
      location: "kj/string.c++:591",
    };
  }
  const used = STRTOD_PREFIX.exec(raw)?.[0].length ?? 0;
  // KJ prints `endPtr` as a C string.
  const rest = raw.slice(used).split("\0", 1)[0]!;
  return {
    description:
      `expected endPtr == s.end() [${rest} == ]; ` +
      `String does not contain valid floating number; s = ${raw}`,
    location: "kj/string.c++:595",
  };
}

/**
 * Parse a JSON string holding a float the way kj's `parseAs<double>()`
 * does: C `strtod()` must consume the whole string. That accepts leading
 * whitespace, a sign, decimal and hex floats, case-insensitive `inf`,
 * `infinity`, and `nan` with an optional `(n-char-sequence)`. Returns null
 * for any other string.
 */
function parseStrictFloatString(raw: string): DynamicValueReader | null {
  const m =
    /^[ \t\n\v\f\r]*([+-]?)(?:(inf(?:inity)?)|(nan(?:\(([A-Za-z0-9_]*)\))?)|0[xX]([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?(?:[pP]([+-]?[0-9]+))?|((?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?))$/i.exec(
      raw,
    );
  const hex = m !== null && m[5] !== undefined && (m[5] !== "" || (m[6] ?? "") !== "");
  if (!(m !== null && (m[8] !== undefined || m[2] !== undefined || m[3] !== undefined || hex))) {
    return null;
  }
  const negative = m![1] === "-";
  if (m![3] !== undefined) {
    const signBit = negative ? 0x8000000000000000n : 0n;
    const payload = m![4] === undefined ? 0n : parseNanPayloadBits(m![4]);
    return DynamicValueReader.fromFloat64Bits(signBit | 0x7ff8000000000000n | payload);
  }
  if (m![2] !== undefined) {
    return DynamicValueReader.fromFloat(negative ? -Infinity : Infinity);
  }
  if (hex) {
    return DynamicValueReader.fromFloat(
      parseHexFloat64(negative, m![5]!, m![6] ?? "", m![7]),
    );
  }
  const value = Number(m![8]);
  return DynamicValueReader.fromFloat(negative ? -value : value);
}

// ---------------------------------------------------------------------------
// $Json annotation metadata & handlers (models AnnotatedHandler in json.c++)
// ---------------------------------------------------------------------------

interface DiscriminatorSpec {
  readonly name: string | null;
  readonly valueName: string | null;
}

function readDiscriminatorPtr(p: Ptr): DiscriminatorSpec {
  if (p.kind !== PtrKind.Struct) {
    return { name: null, valueName: null };
  }
  const hasName = !p.getP(0).isNull;
  const hasValueName = !p.getP(1).isNull;
  return {
    name: hasName ? p.getText(0) : null,
    valueName: hasValueName ? p.getText(1) : null,
  };
}

interface FlattenedGatherEntry {
  readonly name: string;
  readonly field: StructField | null;
  readonly type: Type;
  readonly value: DynamicValueReader;
}

type FieldNameRoute =
  | { readonly kind: "normal"; readonly index: number }
  | {
      readonly kind: "flattened";
      readonly index: number;
      readonly prefixLength: number;
    }
  | { readonly kind: "unionTag" }
  | { readonly kind: "flattenedFromUnion"; readonly prefixLength: number }
  | { readonly kind: "unionValue" };

interface AnnotatedFieldMeta {
  name: string;
  nameForDiscriminant: string;
  prefix: string;
  flattenHandler: AnnotatedStructHandler | null;
}

class AnnotatedEnumHandler implements JsonCustomHandler {
  private readonly schema: EnumSchema;
  private readonly valueToName: string[] = [];
  private readonly nameToOrdinal = new Map<string, number>();

  constructor(schema: EnumSchema) {
    this.schema = schema;
    for (const e of schema.getEnumerants()) {
      let jsonName = e.name;
      const nameAnno = e.findAnnotation(JSON_NAME_ANNOTATION_ID);
      if (nameAnno && nameAnno.rawValue.which === "text") {
        jsonName = nameAnno.rawValue.value;
      }
      this.valueToName.push(jsonName);
      this.nameToOrdinal.set(jsonName, e.getOrdinal());
    }
  }

  encode(_codec: JsonCodec, input: DynamicValueReader): JsonAst {
    const ev = input.asEnum();
    const enumerant = ev.getEnumerant();
    if (enumerant) {
      return { which: "string", value: this.valueToName[enumerant.getIndex()]! };
    }
    return { which: "number", value: ev.getRaw() };
  }

  decode(_codec: JsonCodec, input: JsonAst): DynamicValueReader {
    if (input.which === "number") {
      // C++ `static_cast<uint16_t>(input.getNumber())`. The x86-64 capnp
      // 1.6.1 build truncates through a 32-bit integer, so 2.5 reads as 2,
      // -1 as 65535, 70000 as 4464, and anything outside Int32 range as 0.
      const t = Math.trunc(input.value);
      const raw = t >= -0x80000000 && t <= 0x7fffffff ? t & 0xffff : 0;
      return DynamicValueReader.fromEnum(new DynamicEnum(this.schema, raw));
    }
    assertCapnp(input.which === "string", "JSON", "expected string or number for enum");
    const ord = this.nameToOrdinal.get(input.value);
    assertCapnp(
      ord !== undefined,
      "JSON",
      `invalid enum value '${input.value}' for ${this.schema.getShortDisplayName()}`,
    );
    return DynamicValueReader.fromEnum(new DynamicEnum(this.schema, ord));
  }
}

/**
 * `readTextPointer` when the string slot holds a list that is not bytes.
 * Cap'n Proto 1.6.1 prints this from `capnp/layout.c++:2468`.
 */
const DATA_LIST_AS_TEXT: RecoverableReadError = {
  description:
    "expected ref->listRef.elementSize() == ElementSize::BYTE [(can't stringify) == (can't stringify)]; Schema mismatch: Message contains list pointer of non-bytes where text was expected.",
  location: "capnp/layout.c++:2468",
};

/**
 * Release C++ 1.6.1 `getString()` skips its union check. Null, boolean, and
 * number leave the pointer slot null, so the text is empty. A list or object
 * is a non-byte list: the library throws, and a convert catcher records the
 * layout error and keeps the empty default.
 */
function decodeAnnotatedData(
  codec: JsonCodec,
  input: JsonAst,
  missing: string,
  decodeBytes: (bytes: Uint8Array) => Uint8Array,
  decodeText: (text: string) => Uint8Array,
): DynamicValueReader {
  if (input.which === "null" || input.which === "boolean" || input.which === "number") {
    return DynamicValueReader.fromData(new Uint8Array(0));
  }
  if (input.which !== "string") {
    if (
      (input.which === "array" || input.which === "object") &&
      codec.recoverDecode(DATA_LIST_AS_TEXT)
    ) {
      return DynamicValueReader.fromData(new Uint8Array(0));
    }
    assertCapnp(false, "JSON", missing);
  }
  const bytes = input.bytes;
  return DynamicValueReader.fromData(
    bytes !== undefined ? decodeBytes(bytes) : decodeText(input.value),
  );
}

const BASE64_DATA_HANDLER: JsonCustomHandler = {
  encode(_codec, input) {
    return { which: "string", value: encodeBase64(input.asData()) };
  },
  decode(codec, input) {
    return decodeAnnotatedData(
      codec,
      input,
      "expected base64 string for Data",
      (bytes) => packBase64(bytes.length, (i) => bytes[i]!),
      decodeBase64,
    );
  },
};

const HEX_DATA_HANDLER: JsonCustomHandler = {
  encode(_codec, input) {
    return { which: "string", value: encodeHex(input.asData()) };
  },
  decode(codec, input) {
    return decodeAnnotatedData(
      codec,
      input,
      "expected hex string for Data",
      decodeHexBytes,
      decodeHex,
    );
  },
};

/**
 * `JsonCodec::JsonValueHandler`: a json.capnp `Value` is the JSON it holds,
 * so `{"array": [{"number": 1}]}` is written as `[1]` and read back from it.
 */
const JSON_VALUE_HANDLER: JsonCustomHandler = {
  encode(codec, input) {
    return codec._jsonValueToAst(input.asStruct());
  },
  decodeStruct(codec, input, output) {
    codec._jsonValueFromAst(input, output);
  },
};

class AnnotatedStructHandler implements JsonCustomHandler {
  readonly schema: StructSchema;
  readonly fields: AnnotatedFieldMeta[] = [];
  readonly fieldsByName = new Map<string, FieldNameRoute>();
  readonly unionTagValues = new Map<string, StructField>();
  readonly unionTagName: string | null = null;
  readonly discriminantOffset: number;

  constructor(
    codec: JsonCodec,
    schema: StructSchema,
    discriminator: DiscriminatorSpec | null,
    unionDeclName: string | null,
    dependencies: Schema[],
    readAnnotations: boolean,
  ) {
    this.schema = schema;
    this.discriminantOffset = schema.discriminantOffset;

    let discSpec = discriminator;
    if (!discSpec && readAnnotations) {
      const structDisc = schema.findAnnotation(JSON_DISCRIMINATOR_ANNOTATION_ID);
      if (structDisc && structDisc.rawValue.which === "struct") {
        discSpec = readDiscriminatorPtr(structDisc.rawValue.ptr);
      }
    }

    if (discSpec) {
      // An unnamed discriminator uses the union's own name when the union
      // was flattened into its parent, and omits the tag otherwise.
      this.unionTagName = discSpec.name ?? unionDeclName;
      if (this.unionTagName !== null) {
        this.fieldsByName.set(this.unionTagName, { kind: "unionTag" });
      }
      if (discSpec.valueName !== null) {
        this.fieldsByName.set(discSpec.valueName, { kind: "unionValue" });
      }
    }

    for (const field of schema.getFields()) {
      const fType = field.getType();
      let fName = field.name;
      let prefix = "";
      let flattened = false;
      let subDisc: DiscriminatorSpec | null = null;

      for (const anno of readAnnotations ? field.getAnnotations() : []) {
        if (anno.id === JSON_NAME_ANNOTATION_ID && anno.rawValue.which === "text") {
          fName = anno.rawValue.value;
        } else if (anno.id === JSON_FLATTEN_ANNOTATION_ID) {
          assertCapnp(
            fType.isStruct(),
            "JSON",
            `only struct/group fields can carry $Json.flatten (${field.name})`,
          );
          flattened = true;
          if (anno.rawValue.which === "struct" && !anno.rawValue.ptr.isNull) {
            prefix = anno.rawValue.ptr.getText(0, "");
          }
        } else if (anno.id === JSON_DISCRIMINATOR_ANNOTATION_ID) {
          assertCapnp(
            field.isGroup(),
            "JSON",
            `only union/group fields can carry $Json.discriminator (${field.name})`,
          );
          if (anno.rawValue.which === "struct") {
            subDisc = readDiscriminatorPtr(anno.rawValue.ptr);
          }
        } else if (anno.id === JSON_BASE64_ANNOTATION_ID) {
          assertCapnp(fType.isData(), "JSON", "$Json.base64 requires Data field");
          codec.addFieldHandler(field, BASE64_DATA_HANDLER);
        } else if (anno.id === JSON_HEX_ANNOTATION_ID) {
          assertCapnp(fType.isData(), "JSON", "$Json.hex requires Data field");
          codec.addFieldHandler(field, HEX_DATA_HANDLER);
        }
      }

      let flattenHandler: AnnotatedStructHandler | null = null;
      if (field.isGroup()) {
        const subName = flattened ? field.name : null;
        const subH = codec._loadAnnotatedStructHandler(
          fType.asStruct(),
          subDisc,
          subName,
          dependencies,
          readAnnotations,
        );
        if (flattened) flattenHandler = subH;
      } else if (fType.isStruct() && flattened) {
        flattenHandler = codec._loadAnnotatedStructHandler(
          fType.asStruct(),
          null,
          null,
          dependencies,
          readAnnotations,
        );
      }

      const isUnion = field.isUnionMember;
      if (flattenHandler) {
        for (const childKey of flattenHandler.fieldsByName.keys()) {
          const flatKey = prefix.length > 0 ? `${prefix}${childKey}` : childKey;
          const existing = this.fieldsByName.get(flatKey);
          if (existing) {
            assertCapnp(
              existing.kind === "flattenedFromUnion" && isUnion,
              "JSON",
              `conflicting flattened field '${flatKey}'`,
            );
          } else {
            this.fieldsByName.set(
              flatKey,
              isUnion
                ? { kind: "flattenedFromUnion", prefixLength: prefix.length }
                : {
                    kind: "flattened",
                    index: field.index,
                    prefixLength: prefix.length,
                  },
            );
          }
        }
      }

      const nameForDiscriminant = fName;
      if (!flattened) {
        let usesSharedValueName = false;
        if (isUnion && discSpec && discSpec.valueName !== null) {
          fName = discSpec.valueName;
          usesSharedValueName = true;
        }
        if (!usesSharedValueName) {
          this.fieldsByName.set(fName, { kind: "normal", index: field.index });
        }
      }

      if (isUnion) {
        this.unionTagValues.set(nameForDiscriminant, field);
      }

      let leafType = fType;
      while (leafType.isList()) leafType = leafType.asList().getElementType();
      if (!codec._hasTypeHandler(leafType)) {
        if (leafType.isStruct()) dependencies.push(leafType.asStruct());
        else if (leafType.isEnum()) dependencies.push(leafType.asEnum());
        else if (leafType.isInterface()) dependencies.push(leafType.asInterface());
      }

      this.fields.push({
        name: fName,
        nameForDiscriminant,
        prefix,
        flattenHandler,
      });
    }
  }

  encode(codec: JsonCodec, input: DynamicValueReader): JsonAst {
    const gathered: FlattenedGatherEntry[] = [];
    this.gatherForEncode(codec, input.asStruct(), "", "", gathered);
    return {
      which: "object",
      value: gathered.map((entry) => ({
        name: entry.name,
        value: entry.field
          ? codec._encodeFieldAst(entry.field, entry.value)
          : codec._encodeValueAst(entry.value, entry.type),
      })),
    };
  }

  decode(
    codec: JsonCodec,
    input: JsonAst,
    type: Type,
    builder: MessageBuilder,
  ): DynamicValueReader {
    const st = type.asStruct();
    const slot = builder.allocWords(1);
    const sb = builder.initStructAt(
      new BuilderPointer(builder, slot.seg, slot.word),
      st.dataWordCount,
      st.pointerCount,
    );
    const out = new DynamicStructBuilder(st, sb);
    this.decodeStruct(codec, input, out);
    return DynamicValueReader.fromStruct(out.asReader());
  }

  decodeStruct(
    codec: JsonCodec,
    input: JsonAst,
    output: DynamicStructBuilder,
  ): void {
    assertCapnp(input.which === "object", "JSON", "expected JSON object");
    const unionsSeen = new Set<string>();
    let retries = [...input.value];

    let firstPass = true;
    while (retries.length > 0) {
      const pending: Array<{ name: string; value: JsonAst }> = [];
      for (const prop of retries) {
        if (
          !this.decodeProperty(
            codec,
            prop.name,
            prop.value,
            output,
            unionsSeen,
          )
        ) {
          pending.push(prop);
        }
      }
      if (!firstPass && pending.length === retries.length) {
        break;
      }
      firstPass = false;
      retries = pending;
    }
  }

  private gatherForEncode(
    codec: JsonCodec,
    reader: DynamicStructReader,
    prefix: string,
    morePrefix: string,
    out: FlattenedGatherEntry[],
  ): void {
    const combinedPrefix =
      morePrefix.length > 0 ? `${prefix}${morePrefix}` : prefix;
    const schema = reader.getSchema();

    for (const field of schema.getNonUnionFields()) {
      const info = this.fields[field.index]!;
      if (!reader.has(field, codec.getHasMode())) {
        continue;
      }
      if (info.flattenHandler) {
        info.flattenHandler.gatherForEncode(
          codec,
          reader.get(field).asStruct(),
          combinedPrefix,
          info.prefix,
          out,
        );
      } else {
        out.push({
          name: `${combinedPrefix}${info.name}`,
          field,
          type: field.getType(),
          value: reader.get(field),
        });
      }
    }

    const active = reader.which();
    if (active) {
      const info = this.fields[active.index]!;
      if (this.unionTagName !== null) {
        out.push({
          name: `${combinedPrefix}${this.unionTagName}`,
          field: null,
          type: Type.TEXT,
          value: DynamicValueReader.fromText(info.nameForDiscriminant),
        });
      }
      if (info.flattenHandler) {
        info.flattenHandler.gatherForEncode(
          codec,
          reader.get(active).asStruct(),
          combinedPrefix,
          info.prefix,
          out,
        );
      } else {
        const fType = active.getType();
        if (fType.isVoid() && this.unionTagName !== null) {
          // Explicit discriminator covers void union arms.
        } else {
          out.push({
            name: `${combinedPrefix}${info.name}`,
            field: active,
            type: fType,
            value: reader.get(active),
          });
        }
      }
    }
  }

  private unionInstanceKey(output: DynamicStructBuilder): string {
    return `${output.sb.seg}:${output.sb.word}:${this.discriminantOffset}`;
  }

  private decodeProperty(
    codec: JsonCodec,
    name: string,
    value: JsonAst,
    output: DynamicStructBuilder,
    unionsSeen: Set<string>,
  ): boolean {
    const route = this.fieldsByName.get(name);
    if (!route) {
      assertCapnp(
        !codec.getRejectUnknownFields(),
        "JSON",
        `unknown JSON field '${name}'`,
      );
      return true;
    }

    const fields = output.getSchema().getFields();
    switch (route.kind) {
      case "normal": {
        const field = fields[route.index]!;
        codec._decodeFieldAst(field, value, output);
        return true;
      }
      case "flattened": {
        const field = fields[route.index]!;
        const subBuilder = output.get(field).asStruct();
        const subHandler = this.fields[route.index]!.flattenHandler!;
        return subHandler.decodeProperty(
          codec,
          name.slice(route.prefixLength),
          value,
          subBuilder,
          unionsSeen,
        );
      }
      case "unionTag": {
        assertCapnp(
          value.which === "string",
          "JSON",
          "expected string value for union discriminator",
        );
        const key = this.unionInstanceKey(output);
        const targetField = this.unionTagValues.get(value.value);
        if (targetField) {
          output.clear(targetField);
          unionsSeen.add(key);
        }
        // An unknown discriminator is ignored, including under rejectUnknownFields.
        return true;
      }
      case "flattenedFromUnion": {
        const key = this.unionInstanceKey(output);
        if (!unionsSeen.has(key)) return false;
        const variant = output.which();
        if (!variant) return true;
        const subHandler = this.fields[variant.index]!.flattenHandler;
        assertCapnp(
          subHandler != null,
          "JSON",
          "expected flattened union field",
        );
        return subHandler.decodeProperty(
          codec,
          name.slice(route.prefixLength),
          value,
          output.get(variant).asStruct(),
          unionsSeen,
        );
      }
      case "unionValue": {
        const key = this.unionInstanceKey(output);
        if (!unionsSeen.has(key)) return false;
        const variant = output.which();
        if (!variant) return true;
        codec._decodeFieldAst(variant, value, output);
        return true;
      }
    }
  }
}

/**
 * True when `text` holds a surrogate that is not part of a pair.
 * A lone U+DC00..U+DCFF sentinel is one. A trail after a high surrogate is not.
 */
function hasUnpairedSurrogate(text: string): boolean {
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const code = text.charCodeAt(i);
    if (code < 0xd800 || code > 0xdfff) continue;
    if (code <= 0xdbff && i + 1 < n) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Public JsonCodec class
// ---------------------------------------------------------------------------

export class JsonCodec {
  private prettyPrint: boolean;
  private hasMode: HasMode;
  private maxNestingDepth: number;
  private rejectUnknownFields: boolean;
  private rawText = false;
  private readonly recoverable?: (error: RecoverableReadError) => void;

  private readonly typeHandlers = new Map<string, JsonCustomHandler>();
  private readonly fieldHandlers = new WeakMap<StructField, JsonCustomHandler>();
  private readonly annotatedStructs = new Map<
    string,
    AnnotatedStructHandler | "loading"
  >();
  private readonly annotatedEnums = new Set<string>();

  constructor(opts?: JsonCodecOptions) {
    this.prettyPrint = opts?.prettyPrint ?? false;
    this.hasMode = opts?.hasMode ?? HasMode.NON_NULL;
    checkCountLimit("maxNestingDepth", opts?.maxNestingDepth);
    this.maxNestingDepth = opts?.maxNestingDepth ?? DEFAULT_DEPTH_LIMIT;
    this.rejectUnknownFields = opts?.rejectUnknownFields ?? false;
    this.recoverable = opts?.onRecoverable;
  }

  /**
   * Record one recoverable decode error when a catcher is installed.
   * Returns false when the caller should throw instead.
   */
  recoverDecode(error: RecoverableReadError): boolean {
    if (this.recoverable === undefined) return false;
    this.recoverable(error);
    return true;
  }

  /**
   * A quoted integer for a field of `bits` bits. `parseAs<int64_t>` or
   * `parseAs<uint64_t>` reads the string, then `DynamicValue::Reader::as`
   * narrows it. Under a catcher, a string that does not parse gives 0 and a
   * value too wide for the field is wrapped to its low bits, as C++ does.
   */
  private quotedInteger(raw: string, signed: boolean, bits: number): DynamicValueReader {
    const parsed = parseQuotedInteger(raw, signed);
    let value: bigint;
    if (typeof parsed === "bigint") {
      value = parsed;
    } else if (this.recoverDecode(parsed)) {
      value = 0n;
    } else {
      throw new CapnpError("JSON", parsed.description);
    }
    const narrow = signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value);
    if (narrow !== value) {
      const error = {
        description:
          `expected U(result) == value [${narrow} == ${value}]; ` +
          `Value out-of-range for requested type.; value = ${value}`,
        location: "capnp/dynamic.c++:1739",
      };
      if (!this.recoverDecode(error)) throw new CapnpError("JSON", error.description);
    }
    return signed ? DynamicValueReader.fromInt(narrow) : DynamicValueReader.fromUInt(narrow);
  }

  /**
   * A JSON number stored in an integer field of `bits` bits, as
   * `checkRoundTripFromFloat` in dynamic.c++ converts it: a value below or
   * above the range gives the bound, and a fraction is dropped, each with an
   * error. A value that rounds to 2^63 or 2^64 converts as x86-64 does.
   */
  private floatToInteger(value: number, signed: boolean, bits: number): DynamicValueReader {
    const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
    const max = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
    const fmt = formatKjFloat64;
    const out = (v: bigint): DynamicValueReader =>
      signed ? DynamicValueReader.fromInt(v) : DynamicValueReader.fromUInt(v);
    const fail = (cond: string, line: number): void => {
      const error = {
        description: `expected ${cond}; Value out-of-range for requested type.; value = ${fmt(value)}`,
        location: `capnp/dynamic.c++:${line}`,
      };
      if (!this.recoverDecode(error)) throw new CapnpError("JSON", error.description);
    };
    if (!(value >= Number(min))) {
      fail(`value >= U(MIN) [${fmt(value)} >= ${fmt(Number(min))}]`, 1752);
      return out(min);
    }
    if (!(value <= Number(max))) {
      fail(`value <= U(MAX) [${fmt(value)} <= ${fmt(Number(max))}]`, 1755);
      return out(max);
    }
    let result = BigInt(Math.trunc(value));
    if (result > max) result = signed ? min : 0n;
    if (Number(result) !== value) {
      fail(`U(result) == value [${fmt(Number(result))} == ${fmt(value)}]`, 1759);
    }
    return out(result);
  }

  setPrettyPrint(enabled: boolean): void {
    this.prettyPrint = enabled;
  }

  setHasMode(mode: HasMode): void {
    this.hasMode = mode;
  }

  getHasMode(): HasMode {
    return this.hasMode;
  }

  /** Set `maxNestingDepth`, under the rule of {@link JsonCodecOptions.maxNestingDepth}, where `null` throws. */
  setMaxNestingDepth(depth: number): void {
    checkCountLimit("maxNestingDepth", depth === null ? NaN : depth);
    this.maxNestingDepth = depth;
  }

  setRejectUnknownFields(enabled: boolean): void {
    this.rejectUnknownFields = enabled;
  }

  getRejectUnknownFields(): boolean {
    return this.rejectUnknownFields;
  }

  addTypeHandler(
    typeOrSchema: Type | StructSchema | EnumSchema | ListSchema,
    handler: JsonCustomHandler,
  ): void {
    const t =
      typeOrSchema instanceof Type ? typeOrSchema : typeOrSchema.asType();
    const key = t.canonicalKey();
    const existing = this.typeHandlers.get(key);
    assertCapnp(
      !existing || existing === handler,
      "ARG",
      `type ${key} already has a different JSON handler`,
    );
    this.typeHandlers.set(key, handler);
  }

  addFieldHandler(field: StructField, handler: JsonCustomHandler): void {
    const existing = this.fieldHandlers.get(field);
    assertCapnp(
      !existing || existing === handler,
      "ARG",
      `field ${field.name} already has a different JSON handler`,
    );
    this.fieldHandlers.set(field, handler);
  }

  /** @internal */
  _hasTypeHandler(type: Type): boolean {
    return this.typeHandlers.has(type.canonicalKey());
  }

  /** @internal */
  _loadAnnotatedStructHandler(
    schema: StructSchema,
    discriminator: DiscriminatorSpec | null,
    unionDeclName: string | null,
    dependencies: Schema[],
    readAnnotations = true,
  ): AnnotatedStructHandler {
    const key = schema.brandKey;
    const state = this.annotatedStructs.get(key);
    if (state === "loading") {
      throw new CapnpError(
        "JSON",
        `cyclic $Json.flatten detected on ${schema.displayName}`,
      );
    }
    if (state) return state;

    this.annotatedStructs.set(key, "loading");
    const handler = new AnnotatedStructHandler(
      this,
      schema,
      discriminator,
      unionDeclName,
      dependencies,
      readAnnotations,
    );
    this.annotatedStructs.set(key, handler);
    this.addTypeHandler(schema, handler);
    return handler;
  }

  /**
   * Inspect `schema` and all transitive field dependencies for `$Json`
   * annotations (`name`, `flatten`, `discriminator`, `base64`, `hex`).
   * A json.capnp `Value` is written and read as the raw JSON it holds.
   *
   * With `readAnnotations: false`, structs keep the annotated layout (the
   * active union member last, a null default member still written) and no
   * annotation applies. `capnp eval -o json` 1.6.1 encodes this way.
   */
  handleByAnnotation(schema: Schema, opts?: { readAnnotations?: boolean }): void {
    const readAnnotations = opts?.readAnnotations ?? true;
    if (schema.which === "struct" && schema.id === JSON_VALUE_TYPE_ID) {
      this.addTypeHandler(schema.asStruct(), JSON_VALUE_HANDLER);
    } else if (schema.which === "struct") {
      const deps: Schema[] = [];
      this._loadAnnotatedStructHandler(schema.asStruct(), null, null, deps, readAnnotations);
      for (const dep of deps) {
        this.handleByAnnotation(dep, opts);
      }
    } else if (schema.which === "enum" && readAnnotations) {
      const es = schema.asEnum();
      if (!this.annotatedEnums.has(es.brandKey)) {
        this.annotatedEnums.add(es.brandKey);
        this.addTypeHandler(es, new AnnotatedEnumHandler(es));
      }
    }
  }

  encodeRaw(value: JsonAst): string {
    return this.renderAst(value, 0, false).text;
  }

  /** Parse JSON text, or its UTF-8 bytes; a string is UTF-8 encoded first. */
  decodeRaw(input: string | Uint8Array): JsonAst {
    const bytes = typeof input === "string" ? UTF8_ENC.encode(input) : input;
    const recover =
      this.recoverable === undefined ? undefined : (e: RecoverableReadError) => this.recoverDecode(e);
    return new RawJsonParser(bytesToByteString(bytes), this.maxNestingDepth, recover).parseRoot();
  }

  /**
   * The `encodeBytes` output decoded as UTF-8, so invalid bytes in Text
   * become U+FFFD only after line breaks are chosen on the raw bytes.
   * 0 unpaired surrogates means the rendered text is already that decoding.
   */
  encode(value: PrintableDynamic, type?: Type): string {
    const saved = this.rawText;
    this.rawText = true;
    try {
      const { reader, resolvedType } = coerceInputAndType(value, type);
      const text = this.encodeRaw(this._encodeValueAst(reader, resolvedType));
      // 1 unpaired surrogate, including a lone U+DC00..U+DCFF sentinel, is
      // written by rawStringToBytes and then decoded. A well-formed pair and
      // a code unit at or above U+E000 stay in `text`.
      if (!hasUnpairedSurrogate(text)) return text;
      return TEXT_DEC.decode(rawStringToBytes(text));
    } finally {
      this.rawText = saved;
    }
  }

  /**
   * Encode to UTF-8 bytes with Text written byte for byte, as C++ does, so
   * invalid UTF-8 is kept. A lone surrogate U+DC00 + b that a custom
   * handler puts in a string is written as the byte b.
   */
  encodeBytes(value: PrintableDynamic, type?: Type): Uint8Array {
    const saved = this.rawText;
    this.rawText = true;
    try {
      const { reader, resolvedType } = coerceInputAndType(value, type);
      return rawStringToBytes(this.encodeRaw(this._encodeValueAst(reader, resolvedType)));
    } finally {
      this.rawText = saved;
    }
  }

  decodeStruct(input: string | Uint8Array | JsonAst, output: DynamicStructBuilder): void {
    const ast =
      typeof input === "string" || input instanceof Uint8Array ? this.decodeRaw(input) : input;
    const stType = output.getSchema().asType();
    const handler = this.typeHandlers.get(stType.canonicalKey());
    if (handler?.decodeStruct) {
      handler.decodeStruct(this, ast, output);
      return;
    }
    this.decodeObjectIntoStruct(ast, output);
  }

  decode(
    input: string | JsonAst,
    schema: StructSchema,
    builder: MessageBuilder = new MessageBuilder(),
  ): DynamicStructReader {
    const root = initDynamicRoot(builder, schema);
    this.decodeStruct(input, root);
    return root.asReader();
  }

  decodeValue(
    input: string | JsonAst,
    type: Type,
    builder: MessageBuilder = new MessageBuilder(),
  ): DynamicValueReader {
    const ast = typeof input === "string" ? this.decodeRaw(input) : input;
    return this._decodeValueAst(ast, type, builder);
  }

  /** @internal */
  _encodeFieldAst(field: StructField, value: DynamicValueReader): JsonAst {
    const fh = this.fieldHandlers.get(field);
    if (fh) {
      return fh.encode(this, value, field.getType());
    }
    return this._encodeValueAst(value, field.getType());
  }

  private textForAst(bytes: Uint8Array): string {
    return this.rawText ? rawTextToString(bytes) : TEXT_DEC.decode(bytes);
  }

  /**
   * @internal
   * The JSON a json.capnp `Value` holds. Like `encodeRaw` in json.c++, an
   * unknown member fails.
   */
  _jsonValueToAst(value: DynamicStructReader): JsonAst {
    const member = value.which();
    if (member === null) {
      const schema = value.getSchema();
      const which = value.ptr.getU16(schema.discriminantOffset * 2, 0);
      throw new CapnpError(
        "JSON",
        `unknown JsonValue type; static_cast<uint>(value.which()) = ${which}`,
      );
    }
    const field = value.get(member);
    switch (member.discriminantValue) {
      case 0:
        return { which: "null" };
      case 1:
        return { which: "boolean", value: field.asBool() };
      case 2:
        return { which: "number", value: field.asFloat64() };
      case 3:
        return { which: "string", value: this.textForAst(field.asTextBytes()) };
      case 4: {
        const list = field.asList();
        const items: JsonAst[] = new Array(list.size());
        for (let i = 0; i < items.length; i++) {
          items[i] = this._jsonValueToAst(list.get(i).asStruct());
        }
        return { which: "array", value: items };
      }
      case 5: {
        const list = field.asList();
        const members: Array<{ name: string; value: JsonAst }> = new Array(list.size());
        for (let i = 0; i < members.length; i++) {
          const entry = list.get(i).asStruct();
          members[i] = {
            name: this.textForAst(entry.get("name").asTextBytes()),
            value: this._jsonValueToAst(entry.get("value").asStruct()),
          };
        }
        return { which: "object", value: members };
      }
      case 6: {
        const call = field.asStruct();
        const list = call.get("params").asList();
        const params: JsonAst[] = new Array(list.size());
        for (let i = 0; i < params.length; i++) {
          params[i] = this._jsonValueToAst(list.get(i).asStruct());
        }
        return {
          which: "call",
          fn: this.textForAst(call.get("function").asTextBytes()),
          params,
        };
      }
      case 7:
        return { which: "raw", value: this.textForAst(field.asTextBytes()) };
      default:
        throw new CapnpError(
          "JSON",
          `unknown JsonValue type; static_cast<uint>(value.which()) = ${member.discriminantValue}`,
        );
    }
  }

  /** @internal Store parsed JSON in a json.capnp `Value`, byte for byte. */
  _jsonValueFromAst(input: JsonAst, output: DynamicStructBuilder): void {
    switch (input.which) {
      case "null":
        output.set("null", DynamicValueReader.VOID);
        return;
      case "boolean":
        output.set("boolean", input.value);
        return;
      case "number":
        output.set("number", input.value);
        return;
      case "string":
        output.setTextBytes("string", input.bytes ?? UTF8_ENC.encode(input.value));
        return;
      case "array": {
        const list = output.init("array", input.value.length).asList();
        for (let i = 0; i < input.value.length; i++) {
          this._jsonValueFromAst(input.value[i]!, list.get(i).asStruct());
        }
        return;
      }
      case "object": {
        const list = output.init("object", input.value.length).asList();
        for (let i = 0; i < input.value.length; i++) {
          const member = input.value[i]!;
          const entry = list.get(i).asStruct();
          entry.setTextBytes("name", member.nameBytes ?? UTF8_ENC.encode(member.name));
          this._jsonValueFromAst(member.value, entry.init("value").asStruct());
        }
        return;
      }
      case "call": {
        const call = output.init("call").asStruct();
        call.setTextBytes("function", UTF8_ENC.encode(input.fn));
        const list = call.init("params", input.params.length).asList();
        for (let i = 0; i < input.params.length; i++) {
          this._jsonValueFromAst(input.params[i]!, list.get(i).asStruct());
        }
        return;
      }
      case "raw":
        output.setTextBytes("raw", UTF8_ENC.encode(input.value));
        return;
    }
  }

  /** @internal */
  _encodeValueAst(input: DynamicValueReader, type: Type): JsonAst {
    const th = this.typeHandlers.get(type.canonicalKey());
    if (th) {
      return th.encode(this, input, type);
    }

    switch (type.whichCode) {
      case TypeKind.Void:
        return { which: "null" };
      case TypeKind.Bool:
        return { which: "boolean", value: input.asBool() };
      case TypeKind.Int8:
      case TypeKind.Int16:
      case TypeKind.Int32:
      case TypeKind.UInt8:
      case TypeKind.UInt16:
      case TypeKind.UInt32:
        return { which: "number", value: input.asNumber() };
      case TypeKind.Float32:
      case TypeKind.Float64: {
        const v = type.isFloat32() ? input.asFloat32() : input.asFloat64();
        if (v === Infinity) return { which: "string", value: "Infinity" };
        if (v === -Infinity) return { which: "string", value: "-Infinity" };
        if (Number.isNaN(v)) return { which: "string", value: "NaN" };
        return { which: "number", value: v };
      }
      case TypeKind.Int64:
        return { which: "string", value: input.asInt64().toString(10) };
      case TypeKind.UInt64:
        return { which: "string", value: input.asUInt64().toString(10) };
      case TypeKind.Text:
        return { which: "string", value: this.textForAst(input.asTextBytes()) };
      case TypeKind.Data: {
        const bytes = input.asData();
        checkJsonArrayLength(bytes.length);
        const items: JsonAst[] = new Array(bytes.length);
        for (let i = 0; i < bytes.length; i++) {
          items[i] = { which: "number", value: bytes[i]! };
        }
        return { which: "array", value: items };
      }
      case TypeKind.List: {
        const list = input.asList();
        const elemType = type.asList().getElementType();
        checkJsonArrayLength(list.size());
        const items: JsonAst[] = new Array(list.size());
        for (let i = 0; i < list.size(); i++) {
          items[i] = this._encodeValueAst(list.get(i), elemType);
        }
        return { which: "array", value: items };
      }
      case TypeKind.Enum: {
        const ev = input.asEnum();
        const enumerant = ev.getEnumerant();
        if (enumerant) return { which: "string", value: enumerant.name };
        return { which: "number", value: ev.getRaw() };
      }
      case TypeKind.Struct: {
        const st = input.asStruct();
        const nonUnion = st.getSchema().getNonUnionFields();
        const outFields: Array<{ name: string; value: JsonAst }> = [];

        let active = st.which();
        let unionIsNull = false;
        if (active) {
          unionIsNull = !st.has(active, this.hasMode);
          if (active.discriminantValue === 0 && unionIsNull) {
            active = null;
          }
        }

        for (const field of nonUnion) {
          if (active && active.index < field.index) {
            outFields.push({
              name: active.name,
              value: unionIsNull
                ? { which: "null" }
                : this._encodeFieldAst(active, st.get(active)),
            });
            active = null;
          }
          if (st.has(field, this.hasMode)) {
            outFields.push({
              name: field.name,
              value: this._encodeFieldAst(field, st.get(field)),
            });
          }
        }

        if (active) {
          outFields.push({
            name: active.name,
            value: unionIsNull
              ? { which: "null" }
              : this._encodeFieldAst(active, st.get(active)),
          });
        }

        return { which: "object", value: outFields };
      }
      case TypeKind.Interface:
        throw new CapnpError(
          "UNSUPPORTED",
          "cannot JSON-encode capabilities without a registered handler",
        );
      case TypeKind.AnyPointer:
        throw new CapnpError(
          "UNSUPPORTED",
          "cannot JSON-encode AnyPointer without a registered handler",
        );
      default:
        throw new CapnpError("KIND", `unhandled JSON type ${type.which}`);
    }
  }

  private decodeObjectIntoStruct(
    input: JsonAst,
    output: DynamicStructBuilder,
  ): void {
    if (input.which !== "object" && this.recoverDecode(EXPECTED_OBJECT_VALUE)) return;
    assertCapnp(input.which === "object", "JSON", "expected JSON object");
    const schema = output.getSchema();
    for (const prop of input.value) {
      const field = schema.findFieldByName(prop.name);
      if (field) {
        this._decodeFieldAst(field, prop.value, output);
      } else {
        assertCapnp(
          !this.rejectUnknownFields,
          "JSON",
          `unknown JSON field '${prop.name}'`,
        );
      }
    }
  }

  /** @internal */
  _decodeFieldAst(
    field: StructField,
    value: JsonAst,
    output: DynamicStructBuilder,
  ): void {
    const fType = field.getType();
    const fh = this.fieldHandlers.get(field);
    if (fh) {
      assertCapnp(!!fh.decode, "JSON", `field handler on ${field.name} lacks decode()`);
      output.set(field, fh.decode(this, value, fType, output.sb.builder));
      return;
    }

    if (field.isGroup()) {
      const grp = output.init(field).asStruct();
      this.decodeStruct(value, grp);
      return;
    }

    if (fType.isStruct()) {
      const th = this.typeHandlers.get(fType.canonicalKey());
      if (th && th.decode && !th.decodeStruct) {
        output.set(field, th.decode(this, value, fType, output.sb.builder));
        return;
      }
      const sub = output.init(field).asStruct();
      this.decodeStruct(value, sub);
      return;
    }

    if (fType.isList()) {
      const th = this.typeHandlers.get(fType.canonicalKey());
      if (th?.decode) {
        output.set(field, th.decode(this, value, fType, output.sb.builder));
        return;
      }
      if (value.which !== "array" && this.recoverDecode(EXPECTED_LIST_VALUE)) {
        output.init(field, 0);
        return;
      }
      assertCapnp(value.which === "array", "JSON", `expected array for '${field.name}'`);
      const lb = output.init(field, value.value.length).asList();
      this.decodeArrayIntoList(value.value, lb);
      return;
    }

    if (fType.isText() && value.which === "string" && value.bytes) {
      output.setTextBytes(field, value.bytes);
      return;
    }
    output.set(field, this._decodeValueAst(value, fType, output.sb.builder));
  }

  private decodeArrayIntoList(
    items: readonly JsonAst[],
    lb: DynamicListBuilder,
  ): void {
    const elemType = lb.getSchema().getElementType();
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (elemType.isStruct()) {
        this.decodeStruct(item, lb.get(i).asStruct());
      } else if (elemType.isList()) {
        if (item.which !== "array" && this.recoverDecode(EXPECTED_LIST_VALUE)) {
          lb.init(i, 0);
          continue;
        }
        assertCapnp(item.which === "array", "JSON", "expected nested JSON array");
        const sub = lb.init(i, item.value.length).asList();
        this.decodeArrayIntoList(item.value, sub);
      } else if (elemType.isText() && item.which === "string" && item.bytes) {
        lb.setTextBytes(i, item.bytes);
      } else {
        lb.set(i, this._decodeValueAst(item, elemType, lb.builder));
      }
    }
  }

  /** @internal */
  _decodeValueAst(
    input: JsonAst,
    type: Type,
    builder: MessageBuilder,
  ): DynamicValueReader {
    const th = this.typeHandlers.get(type.canonicalKey());
    if (th) {
      if (th.decode) return th.decode(this, input, type, builder);
      if (th.decodeStruct && type.isStruct()) {
        const tmp = new MessageBuilder();
        const root = initDynamicRoot(tmp, type.asStruct());
        th.decodeStruct(this, input, root);
        return DynamicValueReader.fromStruct(root.asReader());
      }
    }

    switch (type.whichCode) {
      case TypeKind.Void:
        return DynamicValueReader.VOID;
      case TypeKind.Bool:
        assertCapnp(input.which === "boolean", "JSON", "expected boolean value");
        return DynamicValueReader.fromBool(input.value);
      case TypeKind.Int8:
      case TypeKind.Int16:
      case TypeKind.Int32:
      case TypeKind.Int64: {
        let r: DynamicValueReader;
        if (input.which === "number") {
          r = DynamicValueReader.fromFloat(input.value);
        } else if (input.which === "string") {
          return this.quotedInteger(input.value, true, INT_BITS[type.whichCode]!);
        } else {
          throw new CapnpError("JSON", "expected integer value");
        }
        if (this.recoverable !== undefined) {
          return this.floatToInteger(input.value, true, INT_BITS[type.whichCode]!);
        }
        if (type.whichCode === TypeKind.Int8) r.asInt8();
        else if (type.whichCode === TypeKind.Int16) r.asInt16();
        else if (type.whichCode === TypeKind.Int32) r.asInt32();
        else r.asInt64();
        return r;
      }
      case TypeKind.UInt8:
      case TypeKind.UInt16:
      case TypeKind.UInt32:
      case TypeKind.UInt64: {
        let r: DynamicValueReader;
        if (input.which === "number") {
          r = DynamicValueReader.fromFloat(input.value);
        } else if (input.which === "string") {
          return this.quotedInteger(input.value, false, INT_BITS[type.whichCode]!);
        } else {
          throw new CapnpError("JSON", "expected unsigned integer value");
        }
        if (this.recoverable !== undefined) {
          return this.floatToInteger(input.value, false, INT_BITS[type.whichCode]!);
        }
        if (type.whichCode === TypeKind.UInt8) r.asUInt8();
        else if (type.whichCode === TypeKind.UInt16) r.asUInt16();
        else if (type.whichCode === TypeKind.UInt32) r.asUInt32();
        else r.asUInt64();
        return r;
      }
      case TypeKind.Float32:
      case TypeKind.Float64: {
        if (input.which === "null") return DynamicValueReader.fromFloat(NaN);
        if (input.which === "number") {
          return DynamicValueReader.fromFloat(input.value);
        }
        if (input.which === "string") {
          const parsed = parseStrictFloatString(input.value);
          if (parsed !== null) return parsed;
          if (this.recoverDecode(kjParseDoubleError(input.value))) {
            return DynamicValueReader.fromFloat(0);
          }
          throw new CapnpError("JSON", `invalid float string '${input.value}'`);
        }
        throw new CapnpError("JSON", "expected float value");
      }
      case TypeKind.Text:
        assertCapnp(input.which === "string", "JSON", "expected text string");
        return input.bytes
          ? DynamicValueReader.fromTextBytes(input.bytes)
          : DynamicValueReader.fromText(input.value);
      case TypeKind.Data: {
        assertCapnp(input.which === "array", "JSON", "expected byte array for Data");
        const bytes = new Uint8Array(input.value.length);
        for (let i = 0; i < input.value.length; i++) {
          const item = input.value[i]!;
          // json.c++ calls getNumber() unchecked; with NDEBUG a non-number
          // Value reads its zero number word, so the byte is 0.
          if (item.which !== "number") continue;
          assertCapnp(
            Number.isInteger(item.value) &&
              item.value >= 0 &&
              item.value <= 255,
            "JSON",
            "number in Data byte array is not an integer in [0, 255]",
          );
          bytes[i] = item.value;
        }
        return DynamicValueReader.fromData(bytes);
      }
      case TypeKind.List: {
        let elements: readonly JsonAst[] = [];
        if (input.which === "array") {
          elements = input.value;
        } else if (!this.recoverDecode(EXPECTED_LIST_VALUE)) {
          throw new CapnpError("JSON", "expected array for list");
        }
        const tmp = new MessageBuilder();
        const slot = tmp.rootSlot();
        const lb = DynamicListBuilder.allocateAtSlot(
          tmp,
          slot,
          type.asList(),
          elements.length,
        );
        this.decodeArrayIntoList(elements, lb);
        return DynamicValueReader.fromList(lb.asReader());
      }
      case TypeKind.Enum: {
        if (input.which !== "string" && this.recoverDecode(EXPECTED_ENUM_VALUE)) {
          return DynamicValueReader.fromEnum(new DynamicEnum(type.asEnum(), 0));
        }
        assertCapnp(input.which === "string", "JSON", "expected string for enum");
        return DynamicValueReader.fromEnum(
          DynamicEnum.fromEnumerant(type.asEnum().getEnumerantByName(input.value)),
        );
      }
      case TypeKind.Struct: {
        const tmp = new MessageBuilder();
        const root = initDynamicRoot(tmp, type.asStruct());
        this.decodeObjectIntoStruct(input, root);
        return DynamicValueReader.fromStruct(root.asReader());
      }
      case TypeKind.Interface:
        throw new CapnpError(
          "UNSUPPORTED",
          "cannot JSON-decode capabilities without a registered handler",
        );
      case TypeKind.AnyPointer:
        throw new CapnpError(
          "UNSUPPORTED",
          "cannot JSON-decode AnyPointer without a registered handler",
        );
      default:
        throw new CapnpError("KIND", `unhandled JSON decode type ${type.which}`);
    }
  }

  private renderAst(
    value: JsonAst,
    indent: number,
    hasPrefix: boolean,
  ): { text: string; multiline: boolean } {
    switch (value.which) {
      case "null":
        return { text: "null", multiline: false };
      case "boolean":
        return { text: value.value ? "true" : "false", multiline: false };
      case "number":
        return { text: formatKjFloat64(value.value), multiline: false };
      case "string":
        return { text: encodeJsonString(value.value, this.rawText), multiline: false };
      case "raw":
        return { text: value.value, multiline: false };
      case "array": {
        const subIndent = indent + (value.value.length > 1 ? 1 : 0);
        let childMultiline = false;
        const elems = value.value.map((el) => {
          const r = this.renderAst(el, subIndent, false);
          if (r.multiline) childMultiline = true;
          return r.text;
        });
        const joined = this.renderList(
          elems,
          childMultiline,
          indent,
          hasPrefix,
        );
        return { text: `[${joined.text}]`, multiline: joined.multiline };
      }
      case "object": {
        const subIndent = indent + (value.value.length > 1 ? 1 : 0);
        let childMultiline = false;
        const colon = this.prettyPrint ? ": " : ":";
        const elems = value.value.map((f) => {
          const r = this.renderAst(f.value, subIndent, true);
          if (r.multiline) childMultiline = true;
          return `${encodeJsonString(f.name, this.rawText)}${colon}${r.text}`;
        });
        const joined = this.renderList(
          elems,
          childMultiline,
          indent,
          hasPrefix,
        );
        return { text: `{${joined.text}}`, multiline: joined.multiline };
      }
      case "call": {
        const subIndent = indent + (value.params.length > 1 ? 1 : 0);
        let childMultiline = false;
        const elems = value.params.map((p) => {
          const r = this.renderAst(p, subIndent, false);
          if (r.multiline) childMultiline = true;
          return r.text;
        });
        const joined = this.renderList(elems, childMultiline, indent, true);
        return {
          text: `${value.fn}(${joined.text})`,
          multiline: joined.multiline,
        };
      }
    }
  }

  private renderList(
    elements: readonly string[],
    hasMultilineElement: boolean,
    indent: number,
    hasPrefix: boolean,
  ): { text: string; multiline: boolean } {
    if (!this.prettyPrint) {
      return { text: elements.join(","), multiline: false };
    }
    let maxChildSize = 0;
    for (const e of elements) {
      const sz = rawStringByteLength(e);
      if (sz > maxChildSize) maxChildSize = sz;
    }

    if (elements.length > 1 && (hasMultilineElement || maxChildSize > 50)) {
      const indentSpace = " ".repeat((indent + 1) * 2);
      const delim = `,\n${indentSpace}`;
      const prefix = hasPrefix ? `\n${indentSpace}` : " ";
      return {
        text: `${prefix}${elements.join(delim)} `,
        multiline: true,
      };
    }
    return {
      text: elements.join(", "),
      multiline: hasMultilineElement,
    };
  }
}

function coerceInputAndType(
  value: PrintableDynamic,
  explicitType?: Type,
): { reader: DynamicValueReader; resolvedType: Type } {
  if (value instanceof DynamicStructReader) {
    return {
      reader: DynamicValueReader.fromStruct(value),
      resolvedType: explicitType ?? value.getSchema().asType(),
    };
  }
  if (value instanceof DynamicStructBuilder) {
    const r = value.asReader();
    return {
      reader: DynamicValueReader.fromStruct(r),
      resolvedType: explicitType ?? r.getSchema().asType(),
    };
  }
  if (value instanceof DynamicEnum) {
    return {
      reader: DynamicValueReader.fromEnum(value),
      resolvedType: explicitType ?? value.getSchema().asType(),
    };
  }
  if ("getSchema" in value && "size" in value) {
    const r =
      value instanceof DynamicListBuilder ? value.asReader() : value;
    return {
      reader: DynamicValueReader.fromList(r),
      resolvedType: explicitType ?? r.getSchema().asType(),
    };
  }
  if (value instanceof DynamicValueReader) {
    assertCapnp(
      explicitType !== undefined,
      "ARG",
      "JsonCodec.encode(DynamicValueReader) requires an explicit Type",
    );
    return { reader: value, resolvedType: explicitType };
  }
  if (value instanceof DynamicValueBuilder) {
    assertCapnp(
      explicitType !== undefined,
      "ARG",
      "JsonCodec.encode(DynamicValueBuilder) requires an explicit Type",
    );
    return { reader: value.asReader(), resolvedType: explicitType };
  }
  assertCapnp(
    explicitType !== undefined,
    "ARG",
    "JsonCodec.encode requires an explicit Type for capability values",
  );
  return {
    reader: DynamicValueReader.fromCapability(value),
    resolvedType: explicitType,
  };
}

/**
 * Encode a DynamicStruct to JSON (defaults: `pretty = false`, `annotations = true`
 * matching `capnp convert binary:json`).
 */
export function encodeJson(
  value: DynamicStructReader | DynamicStructBuilder,
  opts?: {
    pretty?: boolean;
    hasMode?: HasMode;
    annotations?: JsonAnnotationMode;
  },
): string {
  const codec = new JsonCodec({
    prettyPrint: opts?.pretty ?? false,
    hasMode: opts?.hasMode ?? HasMode.NON_NULL,
  });
  applyAnnotationMode(codec, value.getSchema(), opts?.annotations ?? true);
  return codec.encode(value);
}

/**
 * Like `encodeJson`, but returns UTF-8 bytes with Text copied byte for byte,
 * matching `capnp convert binary:json` on Text that is not valid UTF-8.
 */
export function encodeJsonBytes(
  value: DynamicStructReader | DynamicStructBuilder,
  opts?: {
    pretty?: boolean;
    hasMode?: HasMode;
    annotations?: JsonAnnotationMode;
  },
): Uint8Array {
  const codec = new JsonCodec({
    prettyPrint: opts?.pretty ?? false,
    hasMode: opts?.hasMode ?? HasMode.NON_NULL,
  });
  applyAnnotationMode(codec, value.getSchema(), opts?.annotations ?? true);
  return codec.encodeBytes(value);
}

/**
 * How `encodeJson` treats `$Json` annotations: `true` applies them like
 * `capnp convert`, `false` uses the plain `JsonCodec` layout, and
 * `"layoutOnly"` lays structs out as the annotated handler does without
 * applying any annotation, like `capnp eval -o json`.
 */
export type JsonAnnotationMode = boolean | "layoutOnly";

function applyAnnotationMode(
  codec: JsonCodec,
  schema: StructSchema,
  mode: JsonAnnotationMode,
): void {
  if (mode === "layoutOnly") {
    codec.handleByAnnotation(schema, { readAnnotations: false });
  } else if (mode) {
    codec.handleByAnnotation(schema);
  }
}

/**
 * Decode a JSON object, given as a string or as UTF-8 bytes, into a
 * stream-framed `Message` (defaults:
 * `annotations = true`, `rejectUnknownFields = false`, matching `capnp convert json:binary`).
 */
export function decodeJson(
  input: string | Uint8Array,
  schema: StructSchema,
  opts?: {
    annotations?: boolean;
    rejectUnknownFields?: boolean;
    maxNestingDepth?: number;
    onRecoverable?: (error: RecoverableReadError) => void;
  },
): Message {
  const codec = new JsonCodec({
    rejectUnknownFields: opts?.rejectUnknownFields ?? false,
    maxNestingDepth: opts?.maxNestingDepth ?? DEFAULT_DEPTH_LIMIT,
    onRecoverable: opts?.onRecoverable,
  });
  if (opts?.annotations ?? true) {
    codec.handleByAnnotation(schema);
  }
  const builder = new MessageBuilder();
  const root = initDynamicRoot(builder, schema);
  codec.decodeStruct(input, root);
  return Message.fromFlat(builder.toFlat());
}

/**
 * Split a multi-message JSON stream the way `readOneJson` in the `capnp` CLI
 * does. Braces count everywhere, even inside strings, except in a `#` or
 * `//` comment up to the end of the line. After a `/` the splitter stays in
 * that state, so any later `/` also starts a comment. A message ends at the
 * `{` that follows a closed top-level object. Slices are returned raw, with
 * comments and whitespace left for the JSON parser to reject.
 */
export function splitJsonMessages(input: string): string[] {
  const messages: string[] = [];
  let state: "normal" | "slash" | "comment" = "normal";
  let depth = 0;
  let sawClose = false;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (state === "comment") {
      if (c === "\n") state = "normal";
      continue;
    }
    if (state === "slash" && c === "/") {
      state = "comment";
      continue;
    }
    if (c === "#") {
      state = "comment";
    } else if (c === "/") {
      state = "slash";
    } else if (c === "{") {
      if (depth === 0 && sawClose) {
        messages.push(input.slice(start, i));
        start = i;
        state = "normal";
        sawClose = false;
      }
      depth++;
    } else if (c === "}" && depth > 0) {
      depth--;
      if (depth === 0) sawClose = true;
    }
  }

  if (start < input.length) messages.push(input.slice(start));
  return messages;
}
