/**
 * Zero-size list amplification and list-init limits, matched to capnproto 1.6.1.
 *
 * A composite tag stores its element count in 29 bits. A zero-size element
 * still costs one traversal word, so a 72-byte message cannot expand into a
 * multi-gigabyte encode. `init` rejects counts of 2^29 or more.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  ElemSize,
  Message,
  MessageBuilder,
  SchemaLoader,
  bytesToWords,
  canonicalize,
  encodeJson,
  encodeText,
  initDynamicRoot,
  primitiveBodySize,
  readDynamicRoot,
  storeU64,
  wpMakeList,
  wpMakeStruct,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const goldenDir = join(here, "golden");
const MAX_ELEMS = 2 ** 29 - 1;
const CLI_TRAVERSAL_WORDS = 2 ** 30;

function frameWords(words: bigint[]): Uint8Array {
  const buf = new Uint8Array(8 + words.length * 8);
  buf[4] = words.length & 0xff;
  buf[5] = (words.length >>> 8) & 0xff;
  buf[6] = (words.length >>> 16) & 0xff;
  buf[7] = (words.length >>> 24) & 0xff;
  for (let i = 0; i < words.length; i++) {
    storeU64(buf, 8 + i * 8, words[i]!);
  }
  return buf;
}

/** AddressBook root whose `people` list is a zero-size composite of `count`. */
function addressBookBomb(count: number): Uint8Array {
  const words = new Array<bigint>(8).fill(0n);
  words[0] = wpMakeStruct(0, 0, 1);
  words[1] = wpMakeList(0, ElemSize.Composite, 0);
  words[2] = wpMakeStruct(count, 0, 0);
  return frameWords(words);
}

function emptyPeopleTextAndJson(): { text: string; json: string } {
  const loader = SchemaLoader.fromCgr(
    new Uint8Array(readFileSync(join(goldenDir, "addressbook.cgr.bin"))),
  );
  const schema = loader.resolveStruct("AddressBook");
  const builder = new MessageBuilder();
  const root = initDynamicRoot(builder, schema);
  root.init("people", 0);
  const reader = readDynamicRoot(Message.fromFlat(builder.toFlat()), schema);
  return {
    text: encodeText(reader, { pretty: false }),
    json: encodeJson(reader),
  };
}

function runBomb(mode: string): void {
  const loader = SchemaLoader.fromCgr(
    new Uint8Array(readFileSync(join(goldenDir, "addressbook.cgr.bin"))),
  );
  const schema = loader.resolveStruct("AddressBook");
  const count = mode === "amp" ? MAX_ELEMS : 2 ** 29;
  const opts =
    mode === "hib" ? { traversalWords: CLI_TRAVERSAL_WORDS } : undefined;
  const bytes = addressBookBomb(count);
  if (bytes.byteLength !== 72) {
    console.error(`bomb is ${bytes.byteLength} bytes`);
    process.exit(2);
  }
  const expected = mode === "hib" ? emptyPeopleTextAndJson() : null;
  const t0 = Date.now();
  const heap0 = process.memoryUsage().heapUsed;

  const read = (data: Uint8Array) =>
    readDynamicRoot(Message.fromFlat(data, opts), schema);

  if (mode === "amp") {
    for (const encode of [
      () => encodeText(read(bytes), { pretty: false }),
      () => encodeJson(read(bytes)),
    ]) {
      try {
        encode();
        console.error("expected TRAVERSAL");
        process.exit(3);
      } catch (err) {
        if (!(err instanceof CapnpError) || err.code !== "TRAVERSAL") {
          console.error(err);
          process.exit(4);
        }
      }
    }
  } else {
    let text: string;
    let json: string;
    try {
      const reader = read(bytes);
      text = encodeText(reader, { pretty: false });
      json = encodeJson(read(bytes));
    } catch (err) {
      console.error(err);
      process.exit(5);
    }
    if (text !== expected!.text || json !== expected!.json) {
      console.error(JSON.stringify({ text, json, expected }));
      process.exit(6);
    }
    if (text !== "(people = [])") {
      console.error(JSON.stringify(text));
      process.exit(7);
    }
  }

  const elapsed = Date.now() - t0;
  const heap = process.memoryUsage().heapUsed - heap0;
  if (elapsed > 100) {
    console.error(`elapsed ${elapsed}`);
    process.exit(8);
  }
  if (heap > 1024 * 1024) {
    console.error(`heap ${heap}`);
    process.exit(9);
  }
  process.stdout.write(`ok heap ${heap} ms ${elapsed}\n`);
}

/**
 * Root with 5 data words and 10 pointers. Slot 5 holds a composite list of
 * `zeroSize` zero-word structs and slot 8 a List(Void) of `voids`; a count
 * of -1 leaves that slot null. Slot 9 holds `last`, and `tail` follows the
 * composite tag (or the root when there is no tag).
 */
function amplifiedRoot(
  zeroSize: number,
  voids: number,
  last = 0n,
  tail: bigint[] = [],
): Uint8Array {
  const words = new Array<bigint>(16).fill(0n);
  words[0] = wpMakeStruct(0, 5, 10);
  if (zeroSize >= 0) {
    words[11] = wpMakeList(16 - 11 - 1, ElemSize.Composite, 0);
    words.push(wpMakeStruct(zeroSize, 0, 0));
  }
  if (voids >= 0) words[14] = wpMakeList(0, ElemSize.Void, voids);
  words[15] = last;
  words.push(...tail);
  return frameWords(words);
}

/** `ulimit -v` and a 4 s kill bound a regression that walks every element. */
function runCanonicalBomb(name: string, bytes: Uint8Array): void {
  const t0 = Date.now();
  try {
    canonicalize(Message.fromFlat(bytes));
    console.error(`${name}: expected TRAVERSAL`);
    process.exit(3);
  } catch (err) {
    if (!(err instanceof CapnpError) || err.code !== "TRAVERSAL") {
      console.error(err);
      process.exit(4);
    }
  }
  const elapsed = Date.now() - t0;
  if (elapsed > 100) {
    console.error(`elapsed ${elapsed}`);
    process.exit(8);
  }
  process.stdout.write(`ok ms ${elapsed}\n`);
}

const bombMode = process.env.CAPNP_BOMB_MODE;
if (bombMode === "canon-x01") {
  runCanonicalBomb(bombMode, amplifiedRoot(MAX_ELEMS, -1));
  process.exit(0);
}
if (bombMode === "canon-x03") {
  runCanonicalBomb(bombMode, amplifiedRoot(-1, MAX_ELEMS));
  process.exit(0);
}
if (bombMode) {
  runBomb(bombMode);
  process.exit(0);
}

function runBoundedBomb(mode: string): string {
  const proc = spawnSync(
    "bash",
    [
      "-c",
      'ulimit -v 1048576; exec "$0" "$1"',
      process.execPath,
      fileURLToPath(import.meta.url),
    ],
    {
      timeout: 4000,
      encoding: "utf8",
      env: { ...process.env, CAPNP_BOMB_MODE: mode },
    },
  );
  if (proc.status !== 0) {
    throw new Error(
      `bomb ${mode} status=${proc.status} signal=${proc.signal} stdout=${proc.stdout} stderr=${proc.stderr}`,
    );
  }
  return proc.stdout;
}

describe("zero-size list amplification", () => {
  test("72-byte composite list is rejected inside the time and memory bound", () => {
    const out = runBoundedBomb("amp");
    expect(out.startsWith("ok ")).toBe(true);
  });

  test("composite count bit 29 is not an element, matching an empty list", () => {
    const out = runBoundedBomb("hib");
    expect(out.startsWith("ok ")).toBe(true);
  });

  test("List(Void) of 2^29-1 elements is charged one word each", () => {
    const buf = frameWords([wpMakeList(0, ElemSize.Void, MAX_ELEMS)]);
    const t0 = Date.now();
    const heap0 = process.memoryUsage().heapUsed;
    expect(() => Message.fromFlat(buf).root()).toThrow(CapnpError);
    try {
      Message.fromFlat(buf).root();
    } catch (err) {
      expect(err).toBeInstanceOf(CapnpError);
      expect((err as CapnpError).code).toBe("TRAVERSAL");
    }
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(process.memoryUsage().heapUsed - heap0).toBeLessThan(64 * 1024 * 1024);
  });
});

describe("canonicalize charges amplified lists", () => {
  test("144-byte composite of 2^29-1 zero-size structs is rejected (x01)", () => {
    expect(amplifiedRoot(MAX_ELEMS, -1).byteLength).toBe(144);
    expect(runBoundedBomb("canon-x01").startsWith("ok ")).toBe(true);
  });

  test("136-byte List(Void) of 2^29-1 elements is rejected (x03)", () => {
    expect(amplifiedRoot(-1, MAX_ELEMS).byteLength).toBe(136);
    expect(runBoundedBomb("canon-x03").startsWith("ok ")).toBe(true);
  });

  test("the limit falls where Cap'n Proto 1.6.1 puts it", () => {
    const limit = { traversalWords: 4096 };
    const canon = (bytes: Uint8Array) =>
      canonicalize(Message.fromFlat(bytes, limit), limit).byteLength / 8;
    const over = "Exceeded message traversal limit";
    expect(canon(amplifiedRoot(4093, -1))).toBe(8);
    expect(() => canon(amplifiedRoot(4094, -1))).toThrow(over);
    expect(canon(amplifiedRoot(-1, 4094))).toBe(10);
    expect(() => canon(amplifiedRoot(-1, 4095))).toThrow(over);
    expect(canon(amplifiedRoot(2046, 2047))).toBe(11);
    expect(() => canon(amplifiedRoot(2047, 2047))).toThrow(over);
    // A UInt64 list in the last pointer slot is charged once.
    const u64 = (n: number) =>
      amplifiedRoot(-1, -1, wpMakeList(0, ElemSize.EightBytes, n), new Array(n).fill(1n));
    expect(canon(u64(4079))).toBe(4090);
    expect(() => canon(u64(4080))).toThrow(over);
  });

  test("a bad pointer after an amplified list reports the bad pointer", () => {
    const oob = amplifiedRoot(MAX_ELEMS, MAX_ELEMS, wpMakeStruct(1000, 1, 0));
    expect(() => canonicalize(Message.fromFlat(oob))).toThrow(
      "Message contained out-of-bounds struct pointer.",
    );
  });

  test("a zero-size struct element still counts as a nesting level", () => {
    const canonAt = (bytes: Uint8Array, depthLimit: number) =>
      canonicalize(Message.fromFlat(bytes, { depthLimit }), { depthLimit }).byteLength;
    expect(() => canonAt(amplifiedRoot(5, -1), 2)).toThrow("too deeply-nested");
    expect(canonAt(amplifiedRoot(5, -1), 3)).toBe(64);
    expect(canonAt(amplifiedRoot(0, -1), 2)).toBe(64);
  });

  test("lists under the default limit keep their canonical form", () => {
    const out = canonicalize(Message.fromFlat(amplifiedRoot(2 ** 20, 2 ** 20)));
    expect(out.byteLength).toBe(88);
    const root = Message.fromSegments([out]).root();
    expect(root.getP(5).count).toBe(2 ** 20);
    expect(root.getP(8).count).toBe(2 ** 20);
  });
});

describe("list and blob init limits", () => {
  test("init rejects a list of 2^29 elements and still accepts 2^29-1 voids", () => {
    const loader = SchemaLoader.fromCgr(
      new Uint8Array(readFileSync(join(goldenDir, "dynamic-kitchen.cgr.bin"))),
    );
    const sink = loader.resolveStruct("KitchenSink");
    const root = initDynamicRoot(new MessageBuilder(), sink);
    expect(() => root.init("voids", 2 ** 29)).toThrow(
      "tried to allocate list with too many elements",
    );
    expect(root.init("voids", MAX_ELEMS).asList().size()).toBe(MAX_ELEMS);

    const raw = new MessageBuilder().initRoot(0, 1);
    expect(() => raw.initPrimList(0, ElemSize.Byte, 2 ** 29, 1)).toThrow(
      "tried to allocate list with too many elements",
    );
    expect(() => raw.initPointerList(0, 2 ** 29)).toThrow(
      "tried to allocate list with too many elements",
    );
    expect(() => raw.initCompositeList(0, 2 ** 29, 0, 0)).toThrow(
      "tried to allocate list with too many elements",
    );
    const tooWide = Math.floor(((1 << 29) - 2) / 5) + 1;
    expect(tooWide).toBeLessThanOrEqual(MAX_ELEMS);
    expect(() => raw.initCompositeList(0, tooWide, 1, 4)).toThrow(
      "total size of struct list is larger than max segment size",
    );
  });

  test("text and data init reject sizes past the C++ blob caps", () => {
    const loader = SchemaLoader.fromCgr(
      new Uint8Array(readFileSync(join(goldenDir, "dynamic-kitchen.cgr.bin"))),
    );
    const sink = loader.resolveStruct("KitchenSink");
    const root = initDynamicRoot(new MessageBuilder(), sink);
    expect(() => root.init("title", 2 ** 29 - 1)).toThrow("integer overflow");
    expect(() => root.init("raw", 2 ** 29)).toThrow("integer overflow");
    root.init("title", 0);
    root.init("raw", 0);
  });

  test("primitive body size does not wrap through a 32-bit shift", () => {
    const twoByte = primitiveBodySize(2 ** 28, 16);
    expect(twoByte.nbytes).toBe(2 ** 29);
    expect(twoByte.nwords).toBe(2 ** 26);
    expect(bytesToWords(2 ** 31)).toBe(2 ** 28);
  });
});
