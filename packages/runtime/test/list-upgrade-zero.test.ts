/**
 * In-place struct-list upgrades, byte for byte with Cap'n Proto 1.4.0
 * `getWritableStructListPointer`. The old list body and its landing pad
 * are zero after the copy.
 */

import { describe, expect, beforeAll, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { CapnpError } from "../src/kinds.ts";
import { MessageBuilder } from "../src/builder.ts";
import { DynamicStruct } from "../src/dynamic.ts";
import { SchemaLoader } from "../src/schema.ts";

function capnpVersion(bin: string): string | null {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  return text.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
}

interface CapnpInstall {
  bin: string;
  include: string;
  libDir: string;
}

function locateCapnp140(): CapnpInstall | null {
  const which = spawnSync("which", ["capnp"], { encoding: "utf8" });
  const bin = which.status === 0 ? which.stdout.trim() : "";
  if (!bin || capnpVersion(bin) !== "1.4.0") return null;
  const prefix = dirname(dirname(bin));
  const include = [
    process.env.CAPNP_INCLUDE,
    join(prefix, "include"),
    "/usr/local/include",
    "/usr/include",
    join(homedir(), ".local/include"),
  ]
    .filter((dir): dir is string => !!dir)
    .find((dir) => existsSync(join(dir, "capnp/message.h")));
  if (!include) return null;
  const libDir = [
    join(dirname(include), "lib"),
    join(prefix, "lib"),
    join(prefix, "lib64"),
    "/usr/local/lib",
    "/usr/lib",
  ].find(
    (dir) =>
      existsSync(join(dir, "libcapnp.so")) ||
      existsSync(join(dir, "libcapnp.a")) ||
      existsSync(join(dir, "libcapnp.dylib")),
  );
  if (!libDir) return null;
  return { bin, include, libDir };
}

const capnp140 = locateCapnp140();
const inCi = Boolean(
  process.env.CI ||
    process.env.GITHUB_ACTIONS ||
    process.env.GITLAB_CI ||
    process.env.CIRRUS_CI,
);

function requireCapnp140(): CapnpInstall {
  if (capnp140) return capnp140;
  throw new Error(
    "capnp 1.4.0 was not found on PATH with its headers and libcapnp. Install it, or set CAPNP_INCLUDE to that install's include directory. This test fails in CI instead of skipping.",
  );
}

interface Spec {
  name: string;
  scenario: string;
  first: number;
  mode: "grow" | "fixed";
  blob: number;
  count: number;
  throws?: boolean;
}

const specs: Spec[] = [
  { name: "data list widened in place", scenario: "wide", first: 1024, mode: "grow", blob: 0, count: 3 },
  { name: "empty data list widened in place", scenario: "wide", first: 1024, mode: "grow", blob: 0, count: 0 },
  { name: "data list gains a pointer section", scenario: "addptr", first: 1024, mode: "grow", blob: 0, count: 3 },
  { name: "struct list gains another pointer", scenario: "moreptr", first: 1024, mode: "grow", blob: 0, count: 2 },
  { name: "pointer-only struct list gains a pointer", scenario: "ptronly", first: 1024, mode: "grow", blob: 0, count: 2 },
  { name: "byte list becomes a struct list", scenario: "u8", first: 1024, mode: "grow", blob: 0, count: 9 },
  { name: "two-byte list becomes a struct list", scenario: "u16", first: 1024, mode: "grow", blob: 0, count: 3 },
  { name: "four-byte list becomes a struct list", scenario: "u32", first: 1024, mode: "grow", blob: 0, count: 3 },
  { name: "eight-byte list becomes a struct list", scenario: "u64", first: 1024, mode: "grow", blob: 0, count: 3 },
  { name: "text list becomes a struct list", scenario: "text", first: 1024, mode: "grow", blob: 0, count: 2 },
  { name: "empty text list becomes a struct list", scenario: "text", first: 1024, mode: "grow", blob: 0, count: 0 },
  { name: "void list becomes a struct list", scenario: "void", first: 1024, mode: "grow", blob: 0, count: 4 },
  { name: "bit list upgrade is refused and the bytes stay", scenario: "bit", first: 1024, mode: "grow", blob: 0, count: 8, throws: true },
  { name: "nested struct lists upgrade through get", scenario: "nest", first: 1024, mode: "grow", blob: 0, count: 2 },
  { name: "list of struct lists upgrades through list get", scenario: "matrix", first: 1024, mode: "grow", blob: 0, count: 2 },
  { name: "old far list body and landing pad are cleared", scenario: "wide", first: 16, mode: "grow", blob: 88, count: 2 },
  { name: "upgraded list moves to a new segment", scenario: "wide", first: 16, mode: "grow", blob: 80, count: 2 },
  { name: "fixed-size segments still match after a far upgrade", scenario: "wide", first: 16, mode: "fixed", blob: 80, count: 2 },
  { name: "primitive list far body is cleared", scenario: "u32", first: 16, mode: "grow", blob: 80, count: 4 },
  { name: "text list far body is cleared", scenario: "text", first: 16, mode: "grow", blob: 40, count: 2 },
  { name: "a full segment uses a double-far pad", scenario: "moreptr", first: 24, mode: "grow", blob: 100, count: 2 },
  { name: "tight segment adds a pointer section", scenario: "addptr", first: 8, mode: "grow", blob: 0, count: 3 },
  { name: "void list in a tight segment is cleared", scenario: "void", first: 8, mode: "grow", blob: 40, count: 4 },
  { name: "pointer-only list far body is cleared", scenario: "ptronly", first: 16, mode: "grow", blob: 40, count: 2 },
  // 53688 * 10000 data words exceeds the composite cap ((1<<29)-2). The list
  // still fits in the first segment, so the pointer stays near.
  {
    name: "struct list upgrade past the segment cap leaves the bytes",
    scenario: "cap",
    first: 65536,
    mode: "grow",
    blob: 0,
    count: 53688,
    throws: true,
  },
];

/** Data words in Huge. count * this exceeds the composite segment cap. */
const CAP_DATA_WORDS = 10000;

let oracleBin = "";
let oracleDir = "";
let loader: SchemaLoader;
let capLoader: SchemaLoader;

function writeCapSchema(path: string): void {
  const lines = [
    "@0xa1b2c3d4e5f60719;",
    "",
    "struct Tiny { a @0 :UInt64; }",
    "struct Huge {",
  ];
  for (let i = 0; i < CAP_DATA_WORDS; i++) lines.push(`  f${i} @${i} :UInt64;`);
  lines.push(
    "}",
    "struct TinyHolder { items @0 :List(Tiny); }",
    "struct HugeHolder { items @0 :List(Huge); }",
    "",
  );
  writeFileSync(path, lines.join("\n"));
}

function struct(name: string) {
  return loader.resolveStruct(name);
}

function fillBlob(root: DynamicStruct.Builder, len: number): void {
  if (len <= 0) return;
  const bytes = new Uint8Array(len);
  bytes.fill(0xab);
  root.set("blob", bytes);
}

function build(spec: Spec): {
  bytes: Uint8Array;
  threw: boolean;
  before?: Uint8Array;
  message?: string;
} {
  const b = new MessageBuilder({
    firstWords: spec.first,
    fixedSegmentGrowth: spec.mode === "fixed",
  });
  let threw = false;
  let message = "";
  let before: Uint8Array | undefined;
  const upgrade = (
    built: DynamicStruct.Builder,
    wider: string,
    field: string,
    schemas: SchemaLoader = loader,
  ) => {
    try {
      new DynamicStruct.Builder(schemas.resolveStruct(wider), built.sb).get(field);
    } catch (e) {
      if (!(e instanceof CapnpError)) throw e;
      threw = true;
      message = e.message;
    }
  };
  if (spec.scenario === "wide") {
    const root = DynamicStruct.initRoot(b, struct("SmallHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      items.get(i).asStruct().set("a", 0x1111111111110000n + BigInt(i));
    }
    upgrade(root, "WideHolder", "items");
  } else if (spec.scenario === "addptr") {
    const root = DynamicStruct.initRoot(b, struct("SmallHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      items.get(i).asStruct().set("a", 0x2222222222220000n + BigInt(i));
    }
    upgrade(root, "WithPtrHolder", "items");
  } else if (spec.scenario === "moreptr") {
    const root = DynamicStruct.initRoot(b, struct("WithPtrHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      const el = items.get(i).asStruct();
      el.set("a", 0x3333333333330000n + BigInt(i));
      el.set("name", "nm" + i);
    }
    upgrade(root, "MorePtrHolder", "items");
  } else if (spec.scenario === "ptronly") {
    const root = DynamicStruct.initRoot(b, struct("PtrOnlyHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      items.get(i).asStruct().set("name", "px" + i);
    }
    upgrade(root, "PtrMoreHolder", "items");
  } else if (spec.scenario === "u8") {
    const root = DynamicStruct.initRoot(b, struct("U8Holder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) items.set(i, 0x10 + i);
    upgrade(root, "ByteStructHolder", "items");
  } else if (spec.scenario === "u16") {
    const root = DynamicStruct.initRoot(b, struct("U16Holder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) items.set(i, 0x1000 + i);
    upgrade(root, "U16StructHolder", "items");
  } else if (spec.scenario === "u32") {
    const root = DynamicStruct.initRoot(b, struct("U32Holder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) items.set(i, 0xabc00000 + i);
    upgrade(root, "U32StructHolder", "items");
  } else if (spec.scenario === "u64") {
    const root = DynamicStruct.initRoot(b, struct("U64Holder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      items.set(i, 0x4444444444440000n + BigInt(i));
    }
    upgrade(root, "U64StructHolder", "items");
  } else if (spec.scenario === "text") {
    const root = DynamicStruct.initRoot(b, struct("TextHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) items.set(i, "tx" + i);
    upgrade(root, "TextStructHolder", "items");
  } else if (spec.scenario === "void") {
    const root = DynamicStruct.initRoot(b, struct("VoidHolder"));
    fillBlob(root, spec.blob);
    root.init("items", spec.count);
    upgrade(root, "VoidStructHolder", "items");
  } else if (spec.scenario === "bit") {
    const root = DynamicStruct.initRoot(b, struct("BitHolder"));
    fillBlob(root, spec.blob);
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) items.set(i, i % 2 === 0);
    upgrade(root, "BitStructHolder", "items");
  } else if (spec.scenario === "cap") {
    const root = DynamicStruct.initRoot(b, capLoader.resolveStruct("TinyHolder"));
    const items = root.init("items", spec.count).asList();
    for (let i = 0; i < spec.count; i++) {
      items.get(i).asStruct().set("a", BigInt(i + 1));
    }
    before = Uint8Array.from(b.toFlat());
    upgrade(root, "HugeHolder", "items", capLoader);
  } else if (spec.scenario === "nest") {
    const root = DynamicStruct.initRoot(b, struct("NestSmallHolder"));
    const rows = root.init("rows", 2).asList();
    for (let r = 0; r < 2; r++) {
      const inner = rows.get(r).asStruct().init("inner", spec.count).asList();
      for (let i = 0; i < spec.count; i++) {
        inner.get(i).asStruct().set("a", 0x5500000000000000n + BigInt(r * 10 + i));
      }
    }
    const up = new DynamicStruct.Builder(struct("NestWideHolder"), root.sb);
    const urows = up.get("rows").asList();
    urows.get(0).asStruct().get("inner");
    urows.get(1).asStruct().get("inner");
  } else if (spec.scenario === "matrix") {
    const root = DynamicStruct.initRoot(b, struct("MatrixSmall"));
    const rows = root.init("rows", 2).asList();
    for (let r = 0; r < 2; r++) {
      const inner = rows.init(r, spec.count).asList();
      for (let i = 0; i < spec.count; i++) {
        inner.get(i).asStruct().set("a", 0x6600000000000000n + BigInt(r * 10 + i));
      }
    }
    const up = new DynamicStruct.Builder(struct("MatrixWide"), root.sb).get("rows").asList();
    up.get(0);
    up.get(1);
  } else {
    throw new Error(`unknown scenario ${spec.scenario}`);
  }
  return { bytes: b.toFlat(), threw, before, message };
}

function expectSameBytes(name: string, actual: Uint8Array, expected: Uint8Array): void {
  if (actual.length !== expected.length) {
    throw new Error(`${name}: length ${actual.length} != capnp ${expected.length}`);
  }
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        `${name}: byte ${i} is ${actual[i]!.toString(16)}, capnp 1.4.0 wrote ${expected[i]!.toString(16)}`,
      );
    }
  }
}

describe.skipIf(!capnp140 && !inCi)("struct list upgrade bytes match capnp 1.4.0", () => {
  beforeAll(() => {
    const install = requireCapnp140();
    if (spawnSync("g++", ["--version"]).status !== 0) {
      throw new Error("g++ is required to compile the capnp 1.4.0 upgrade oracle");
    }
    const dir = mkdtempSync(join(tmpdir(), "capnp-list-upgrade-"));
    oracleDir = dir;
    const schema = join(import.meta.dir, "list-upgrade.capnp");
    const src = join(import.meta.dir, "list-upgrade-oracle.c++");
    copyFileSync(schema, join(dir, "list-upgrade.capnp"));
    copyFileSync(src, join(dir, "list-upgrade-oracle.c++"));
    writeCapSchema(join(dir, "list-upgrade-cap.capnp"));
    const compiledSchema = spawnSync(
      install.bin,
      ["compile", "-oc++", "list-upgrade.capnp"],
      { cwd: dir, encoding: "utf8" },
    );
    if (compiledSchema.status !== 0) {
      throw new Error(`capnp compile failed: ${compiledSchema.stderr}`);
    }
    const cgr = spawnSync(install.bin, ["compile", "-o-", "list-upgrade.capnp"], {
      cwd: dir,
    });
    if (cgr.status !== 0) {
      throw new Error(`capnp compile -o- failed: ${cgr.stderr}`);
    }
    loader = SchemaLoader.fromCgr(new Uint8Array(cgr.stdout));
    const capCgr = spawnSync(install.bin, ["compile", "-o-", "list-upgrade-cap.capnp"], {
      cwd: dir,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (capCgr.status !== 0) {
      throw new Error(`capnp compile cap schema failed: ${capCgr.stderr}`);
    }
    capLoader = SchemaLoader.fromCgr(new Uint8Array(capCgr.stdout));
    const bin = join(dir, "oracle");
    const linked = spawnSync(
      "g++",
      [
        "-std=c++17",
        "-O2",
        "-o",
        bin,
        join(dir, "list-upgrade-oracle.c++"),
        join(dir, "list-upgrade.capnp.c++"),
        `-I${dir}`,
        `-I${install.include}`,
        `-L${install.libDir}`,
        `-Wl,-rpath,${install.libDir}`,
        "-lcapnpc",
        "-lcapnp",
        "-lkj",
        "-pthread",
      ],
      { encoding: "utf8" },
    );
    if (linked.status !== 0) {
      throw new Error(`g++ upgrade oracle failed: ${linked.stderr}`);
    }
    oracleBin = bin;
  }, 120_000);

  for (const spec of specs) {
    test(spec.name, () => {
      const ts = build(spec);
      const args = [
        spec.scenario,
        String(spec.first),
        spec.mode,
        String(spec.blob),
        String(spec.count),
      ];
      if (spec.scenario === "cap") args.push("list-upgrade-cap.capnp");
      const cpp = spawnSync(oracleBin, args, { cwd: oracleDir, encoding: "buffer" });
      const err = cpp.stderr ? Buffer.from(cpp.stderr).toString("utf8") : "";
      expect(cpp.status, err).toBe(spec.throws ? 3 : 0);
      expect(ts.threw).toBe(spec.throws === true);
      if (spec.scenario === "cap") {
        expect(err).toContain("total size of struct list is larger than max segment size");
        expect(ts.message).toContain(
          "total size of struct list is larger than max segment size",
        );
        expectSameBytes(`${spec.name} unchanged`, ts.bytes, ts.before!);
      }
      expectSameBytes(spec.name, ts.bytes, new Uint8Array(cpp.stdout));
    });
  }
});
