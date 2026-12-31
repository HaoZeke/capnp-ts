import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  DEFAULT_TRAVERSAL_WORDS,
  DynamicStruct,
  ElemSize,
  Message,
  MessageBuilder,
  SchemaLoader,
  canonicalizeFlat,
  decodeJson,
  encodeJson,
  frameSegments,
  loadU32,
  loadU8,
  pack,
  storeU32,
  storeU64,
  unpack,
  wpKind,
  wpMakeList,
} from "../src/index.ts";
import { convertStream, ImplausibleInputError, runCli } from "../src/cli.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function segments(count: number, firstWords: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    out.push(new Uint8Array(i === 0 ? firstWords * 8 : 0));
  }
  return out;
}

test("unknown JSON fields are ignored", () => {
  const loader = SchemaLoader.fromCgr(
    readFileSync(join(root, "packages/runtime/test/golden/dynamic-kitchen.cgr.bin")),
  );
  const schema = loader.resolveStruct("KitchenSink");
  const rich = '{"title":"Note","extra":1,"nope":{"a":2}}';
  const plain = '{"title":"Note"}';
  const richMsg = decodeJson(rich, schema);
  const plainMsg = decodeJson(plain, schema);
  expect(sameBytes(richMsg.copyFlat(), plainMsg.copyFlat())).toBe(true);
  const richText = encodeJson(DynamicStruct.fromMessage(richMsg, schema));
  const plainText = encodeJson(DynamicStruct.fromMessage(plainMsg, schema));
  expect(richText).toBe(plainText);
  expect(richText.includes('"extra"')).toBe(false);
  expect(richText.includes('"nope"')).toBe(false);
  try {
    decodeJson(rich, schema, { rejectUnknownFields: true });
    throw new Error("expected JSON");
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    expect((err as CapnpError).code).toBe("JSON");
    expect((err as CapnpError).message).toContain("unknown JSON field 'extra'");
  }
});

test("a short load returns zero bytes", () => {
  expect(loadU32(new Uint8Array(0), 0)).toBe(0);
  expect(loadU8(new Uint8Array(0), 0)).toBe(undefined as unknown as number);
  expect(loadU32(new Uint8Array([0x11]), 0)).toBe(17);
});

test("word budget and nesting use different error codes", () => {
  const data = new Uint8Array(8);
  storeU64(data, 0, wpMakeList(0, ElemSize.Void, DEFAULT_TRAVERSAL_WORDS));
  try {
    Message.fromSegments([{ data, words: 1 }]).root();
    throw new Error("expected TRAVERSAL");
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    expect((err as CapnpError).code).toBe("TRAVERSAL");
  }

  const built = new MessageBuilder();
  const slot = built.initRoot(0, 1);
  slot.initStruct(0, 1, 0).setU32(0, 7);
  const nested = Message.fromFlat(built.toFlat(), { depthLimit: 1 });
  expect(nested.root().depth).toBe(0);
  try {
    nested.root().getP(0);
    throw new Error("expected DEPTH");
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    expect((err as CapnpError).code).toBe("DEPTH");
  }
});

test("a far root at nesting limit 1 stays readable", () => {
  function frame(firstWords?: number): { segments: number; flat: Uint8Array } {
    const built = new MessageBuilder(firstWords === undefined ? {} : { firstWords });
    const slot = built.initRoot(1, 1);
    slot.setU32(0, 99);
    slot.initStruct(0, 1, 0).setU32(0, 5);
    return { segments: built.segmentCount, flat: built.toFlat() };
  }

  function readAtLimit(flat: Uint8Array): void {
    const msg = Message.fromFlat(flat, { depthLimit: 1 });
    expect(msg.root().depth).toBe(0);
    expect(msg.root().getU32(0)).toBe(99);
    try {
      msg.root().getP(0);
      throw new Error("expected DEPTH");
    } catch (err) {
      expect(err).toBeInstanceOf(CapnpError);
      expect((err as CapnpError).code).toBe("DEPTH");
    }
  }

  const far = frame(1);
  expect(far.segments).toBeGreaterThan(1);
  readAtLimit(far.flat);
  const near = frame();
  expect(near.segments).toBe(1);
  readAtLimit(near.flat);
});

function builderWord(built: MessageBuilder, seg: number, word: number): bigint {
  const bytes = built.segmentData(seg);
  const offset = word * 8;
  let value = 0n;
  for (let i = 0; i < 8; i++) value |= BigInt(bytes[offset + i]!) << BigInt(i * 8);
  return value;
}

test("a far text pointer and a far data pointer stay readable at nesting limit 1", () => {
  const text = new MessageBuilder({ firstWords: 1 });
  text.initRoot(0, 1).setText(0, "hi");
  expect(text.segmentCount).toBe(3);
  expect(wpKind(builderWord(text, 1, 0))).toBe(2);
  const textRoot = Message.fromFlat(text.toFlat(), { depthLimit: 1 }).root();
  expect(textRoot.depth).toBe(0);
  expect(textRoot.getText(0)).toBe("hi");

  const data = new MessageBuilder({ firstWords: 1 });
  data.initRoot(0, 1).setData(0, Uint8Array.of(1, 2, 3));
  expect(data.segmentCount).toBe(3);
  expect(wpKind(builderWord(data, 1, 0))).toBe(2);
  const dataRoot = Message.fromFlat(data.toFlat(), { depthLimit: 1 }).root();
  expect(dataRoot.depth).toBe(0);
  expect(dataRoot.getData(0)).toEqual(Uint8Array.of(1, 2, 3));
});

test("setBool takes a bit offset", () => {
  const built = new MessageBuilder();
  const root = built.initRoot(1, 0);
  root.setBool(8, true);
  const bytes = built.segmentData(root.seg);
  expect(bytes[root.word * 8 + 1]).toBe(1);
  const reader = Message.fromFlat(built.toFlat()).root();
  expect(reader.getU8(1)).toBe(1);
  expect(reader.getU8(8)).toBe(0);
});

test("a data setter past the data section leaves the next object", () => {
  const built = new MessageBuilder();
  const root = built.initRoot(1, 1);
  const next = root.initStruct(0, 1, 0);
  next.setU32(0, 0xaabbccdd);
  root.setU32(16, 0x01020304);
  const child = Message.fromFlat(built.toFlat()).root().getP(0);
  expect(child.getU32(0)).toBe(0xaabbccdd);
});

test("a data setter past the live segment throws BOUNDS", () => {
  const built = new MessageBuilder();
  const root = built.initRoot(1, 0);
  let thrown: unknown;
  try {
    root.setU32(8, 1);
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(CapnpError);
  expect((thrown as CapnpError).code).toBe("BOUNDS");
});

test("a format mismatch returns status 1 and convertStream throws", async () => {
  const built = new MessageBuilder();
  built.initRoot(0, 0);
  const stdin = built.toFlat();
  const schema = join(root, "packages/runtime/test/golden/addressbook.cgr.bin");
  const argv = ["convert", "binary:json", schema, "AddressBook"];
  const errs: string[] = [];
  const code = await runCli(argv, {
    stdin,
    stdout() {},
    stderr(message) {
      errs.push(message);
    },
  });
  expect(code).toBe(1);
  expect(errs.join("\n")).toContain(
    'The input is not in "binary" format. It looks like it is in "flat" format.',
  );

  const cli = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.ts");
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `const { main } = await import(${JSON.stringify(cli)}); process.exit(await main(${JSON.stringify(argv)}));`,
    ],
    { input: Buffer.from(stdin) },
  );
  expect(child.status).toBe(1);
  expect(Buffer.from(child.stderr).toString("utf8")).toContain(
    'The input is not in "binary" format. It looks like it is in "flat" format.',
  );

  const emptyErrs: string[] = [];
  const empty = await runCli(argv, {
    stdin: new Uint8Array(),
    stdout() {},
    stderr(message) {
      emptyErrs.push(message);
    },
  });
  expect(empty).toBe(1);
  expect(emptyErrs).toEqual(["capnp-ts: Premature EOF"]);

  try {
    convertStream(stdin, "binary", "json");
    throw new Error("expected ImplausibleInputError");
  } catch (err) {
    expect(err).toBeInstanceOf(ImplausibleInputError);
    expect(err).toBeInstanceOf(CapnpError);
    expect((err as CapnpError).code).toBe("ARG");
    expect((err as CapnpError).message).toContain(
      'The input is not in "binary" format. It looks like it is in "flat" format.',
    );
  }
});

test("compactFramed keeps one segment on a 16000-byte Data field", () => {
  const built = new MessageBuilder({ firstWords: 4096 });
  const rootSlot = built.initRoot(0, 1);
  const payload = new Uint8Array(16000);
  payload[0] = 1;
  rootSlot.setData(0, payload);
  const flat = built.toFlat();
  expect(built.segmentCount).toBe(1);
  expect(flat.length).toBe(16024);
  expect(loadU32(flat, 0)).toBe(0);

  const back = unpack(pack(flat, { compactFramed: true }));
  expect(back.length).toBe(16024);
  expect(Message.fromFlat(back).segmentCount).toBe(1);

  const capnp = spawnSync("capnp", ["convert", "binary:packed"], { input: Buffer.from(flat) });
  expect(capnp.status).toBe(0);
  const cpp = unpack(new Uint8Array(capnp.stdout));
  expect(cpp.length).toBe(16040);
  expect(Message.fromFlat(cpp).segmentCount).toBe(2);

  const canon = canonicalizeFlat(flat);
  expect(canon.length).toBe(16016);
  const cppCanon = spawnSync("capnp", ["convert", "binary:canonical"], { input: Buffer.from(flat) });
  expect(cppCanon.status).toBe(0);
  expect(sameBytes(canon, new Uint8Array(cppCanon.stdout))).toBe(true);
});

const PACKED_CHUNK_PROBE = `
#include <capnp/serialize-packed.h>
#include <kj/io.h>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <utility>
#include <vector>

static std::vector<uint8_t> packChunks(const std::vector<std::pair<const uint8_t*, size_t>>& chunks) {
  kj::VectorOutputStream raw;
  {
    kj::BufferedOutputStreamWrapper buffered(raw);
    capnp::_::PackedOutputStream packed(buffered);
    for (auto chunk : chunks) packed.write(chunk.first, chunk.second);
  }
  auto arr = raw.getArray();
  return std::vector<uint8_t>(arr.begin(), arr.end());
}

static void dump(const char* label, const std::vector<uint8_t>& bytes) {
  std::cout << label;
  for (auto b : bytes) {
    char buf[8];
    std::snprintf(buf, sizeof(buf), " %02x", b);
    std::cout << buf;
  }
  std::cout << "\\n";
}

int main() {
  alignas(8) uint32_t table[4] = {2, 4, 4, 1};
  alignas(8) uint8_t seg0[32] = {};
  alignas(8) uint8_t seg1[32] = {};
  alignas(8) uint8_t seg2[8] = {0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88};
  std::vector<uint8_t> whole;
  auto append = [&](const void* p, size_t n) {
    auto bytes = static_cast<const uint8_t*>(p);
    whole.insert(whole.end(), bytes, bytes + n);
  };
  append(table, sizeof(table));
  append(seg0, sizeof(seg0));
  append(seg1, sizeof(seg1));
  append(seg2, sizeof(seg2));
  dump("zero-one", packChunks({{whole.data(), whole.size()}}));
  dump("zero-chunks", packChunks({
    {reinterpret_cast<const uint8_t*>(table), sizeof(table)},
    {seg0, sizeof(seg0)},
    {seg1, sizeof(seg1)},
    {seg2, sizeof(seg2)},
  }));

  alignas(8) uint32_t table2[4] = {1, 1, 1, 0};
  alignas(8) uint8_t wordA[8];
  alignas(8) uint8_t wordB[8];
  std::memset(wordA, 0x11, sizeof(wordA));
  std::memset(wordB, 0x22, sizeof(wordB));
  std::vector<uint8_t> whole2;
  auto append2 = [&](const void* p, size_t n) {
    auto bytes = static_cast<const uint8_t*>(p);
    whole2.insert(whole2.end(), bytes, bytes + n);
  };
  append2(table2, sizeof(table2));
  append2(wordA, sizeof(wordA));
  append2(wordB, sizeof(wordB));
  dump("verb-one", packChunks({{whole2.data(), whole2.size()}}));
  dump("verb-chunks", packChunks({
    {reinterpret_cast<const uint8_t*>(table2), sizeof(table2)},
    {wordA, sizeof(wordA)},
    {wordB, sizeof(wordB)},
  }));
  return 0;
}
`;

function capnp140Libs(): { include: string; libDir: string } {
  const which = spawnSync("which", ["capnp"], { encoding: "utf8" });
  if (which.status !== 0) throw new Error("capnp 1.4.0 is required");
  const prefix = dirname(dirname(which.stdout.trim()));
  const include = [
    process.env.CAPNP_INCLUDE,
    join(prefix, "include"),
    join(prefix, "..", "include"),
  ]
    .filter((dir): dir is string => !!dir)
    .find((dir) => existsSync(join(dir, "capnp/serialize-packed.h")));
  if (!include) throw new Error("capnp 1.4.0 headers are required");
  const libDir = [join(dirname(include), "lib"), join(prefix, "lib"), join(prefix, "lib64")].find(
    (dir) => existsSync(join(dir, "libcapnp.so")) || existsSync(join(dir, "libcapnp.a")),
  );
  if (!libDir) throw new Error("libcapnp for 1.4.0 is required");
  return { include, libDir };
}

function packedChunkProbe(): Record<string, Uint8Array> {
  const { include, libDir } = capnp140Libs();
  const dir = mkdtempSync(join(tmpdir(), "capnp-chunk-"));
  const src = join(dir, "probe.c++");
  const bin = join(dir, "probe");
  writeFileSync(src, PACKED_CHUNK_PROBE);
  const compiled = spawnSync(
    "g++",
    [
      "-std=c++17",
      "-O2",
      "-o",
      bin,
      src,
      `-I${include}`,
      `-L${libDir}`,
      `-Wl,-rpath,${libDir}`,
      "-lcapnp",
      "-lkj",
      "-pthread",
    ],
    { encoding: "utf8" },
  );
  if (compiled.status !== 0) throw new Error(compiled.stderr);
  const ran = spawnSync(bin, [], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(ran.stderr);
  const out: Record<string, Uint8Array> = {};
  for (const line of ran.stdout.trim().split("\n")) {
    const [name, ...hex] = line.split(" ");
    out[name!] = Uint8Array.from(hex.map((byte) => Number.parseInt(byte, 16)));
  }
  return out;
}

function zeroRunFrame(): Uint8Array {
  const sizes = [4, 4, 1];
  let tableBytes = 4 + 4 * sizes.length;
  if (tableBytes % 8 !== 0) tableBytes += 4;
  const frame = new Uint8Array(tableBytes + sizes.reduce((sum, n) => sum + n, 0) * 8);
  storeU32(frame, 0, sizes.length - 1);
  for (let i = 0; i < sizes.length; i++) storeU32(frame, 4 + 4 * i, sizes[i]!);
  for (let i = 0; i < 8; i++) frame[frame.length - 8 + i] = 0x11 * (i + 1);
  return frame;
}

function verbatimFrame(): Uint8Array {
  const sizes = [1, 1];
  let tableBytes = 4 + 4 * sizes.length;
  if (tableBytes % 8 !== 0) tableBytes += 4;
  const frame = new Uint8Array(tableBytes + 16);
  storeU32(frame, 0, sizes.length - 1);
  for (let i = 0; i < sizes.length; i++) storeU32(frame, 4 + 4 * i, sizes[i]!);
  const body = tableBytes;
  frame.fill(0x11, body, body + 8);
  frame.fill(0x22, body + 8, body + 16);
  return frame;
}

test("pack matches per-chunk PackedOutputStream writes", () => {
  const probe = packedChunkProbe();
  const zeros = zeroRunFrame();
  expect(zeros.length).toBe(88);
  const packedZeros = pack(zeros);
  expect(packedZeros.length).toBe(20);
  expect([...packedZeros]).toEqual([...probe["zero-chunks"]!]);
  expect(probe["zero-one"]!.length).toBe(18);

  const words = verbatimFrame();
  expect(words.length).toBe(32);
  const packedWords = pack(words);
  expect(packedWords.length).toBe(25);
  expect([...packedWords]).toEqual([...probe["verb-chunks"]!]);
  expect(probe["verb-one"]!.length).toBe(23);
});

const PACKED_READER_PROBE = `
#include <capnp/serialize-packed.h>
#include <kj/exception.h>
#include <kj/io.h>
#include <unistd.h>
#include <cstdint>
#include <exception>
#include <iostream>
#include <vector>

int main() {
  std::vector<uint8_t> buf;
  uint8_t tmp[4096];
  for (;;) {
    ssize_t n = ::read(0, tmp, sizeof(tmp));
    if (n == 0) break;
    if (n < 0) return 1;
    buf.insert(buf.end(), tmp, tmp + n);
  }
  kj::ArrayInputStream input(kj::arrayPtr(buf.data(), buf.size()));
  try {
    {
      capnp::PackedMessageReader reader(input);
      (void)reader.getSegment(0);
    }
    std::cout << "ok\\n";
  } catch (const kj::Exception& ex) {
    std::cout << "throw " << ex.getDescription().cStr() << "\\n";
  } catch (const std::exception& ex) {
    std::cout << "throw " << ex.what() << "\\n";
  }
  return 0;
}
`;

function packedReaderProbe(): (packed: Uint8Array) => string {
  const { include, libDir } = capnp140Libs();
  const dir = mkdtempSync(join(tmpdir(), "capnp-pread-"));
  const src = join(dir, "probe.c++");
  const bin = join(dir, "probe");
  writeFileSync(src, PACKED_READER_PROBE);
  const compiled = spawnSync(
    "g++",
    [
      "-std=c++17",
      "-O2",
      "-o",
      bin,
      src,
      `-I${include}`,
      `-L${libDir}`,
      `-Wl,-rpath,${libDir}`,
      "-lcapnp",
      "-lkj",
      "-pthread",
    ],
    { encoding: "utf8" },
  );
  if (compiled.status !== 0) throw new Error(compiled.stderr);
  return (packed) => {
    const ran = spawnSync(bin, [], { input: packed, encoding: "utf8" });
    if (ran.status !== 0) throw new Error(ran.stderr);
    return ran.stdout.trim();
  };
}

test("unpack of 512 segments follows the segment body", () => {
  const empty = unpack(pack(frameSegments(segments(512, 0))));
  expect(empty.length).toBe(2056);
  expect(loadU32(empty, 0)).toBe(511);

  try {
    unpack(pack(frameSegments(segments(512, 1))));
    throw new Error("expected FRAMING");
  } catch (err) {
    expect(err).toBeInstanceOf(CapnpError);
    expect((err as CapnpError).code).toBe("FRAMING");
    expect((err as CapnpError).message).toContain("too many segments");
  }
});

test("C++ 1.4.0 PackedMessageReader throws on both 512-segment frames", () => {
  const read = packedReaderProbe();
  const zero = read(pack(frameSegments(segments(512, 0))));
  const one = read(pack(frameSegments(segments(512, 1))));
  expect(zero.startsWith("throw ")).toBe(true);
  expect(one.startsWith("throw ")).toBe(true);
  expect(zero).toContain("too many segments");
  expect(one).toContain("too many segments");
});
