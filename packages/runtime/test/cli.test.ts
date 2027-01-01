import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DynamicStruct,
  Message,
  SchemaLoader,
  TextCodec,
  canonicalizeFlat,
  loadU32,
  unpack,
} from "../src/index.ts";
import {
  type WireFormat,
  formatNeedsSchema,
  runCli,
} from "../src/cli.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const goldenDir = join(here, "golden");
const cliBin = join(here, "..", "bin", "capnp-ts.mjs");
const hasCapnp = spawnSync("capnp", ["--version"]).status === 0;
const hasNode = spawnSync("node", ["--version"]).status === 0;

function readGolden(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(goldenDir, name)));
}

async function execCliInMemory(
  argv: string[],
  stdin: Uint8Array = new Uint8Array(0),
): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
  const chunks: Uint8Array[] = [];
  const errs: string[] = [];
  const code = await runCli(argv, {
    stdin,
    stdout: (c) => chunks.push(c),
    stderr: (m) => errs.push(m),
  });
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { code, stdout: out, stderr: errs.join("\n") };
}

function execCapnp(
  argv: string[],
  stdin: Uint8Array = new Uint8Array(0),
): { code: number; stdout: Uint8Array; stderr: string } {
  const proc = spawnSync("capnp", argv, { input: Buffer.from(stdin) });
  return {
    code: proc.status ?? 1,
    stdout: new Uint8Array(proc.stdout ?? Buffer.alloc(0)),
    stderr: (proc.stderr ?? Buffer.alloc(0)).toString("utf8"),
  };
}

const ALL_FORMATS: readonly WireFormat[] = [
  "binary",
  "packed",
  "flat",
  "flat-packed",
  "canonical",
  "text",
  "json",
];

describe("capnp-ts CLI (encode, decode, convert, eval)", () => {
  test("converts AddressBook and KitchenSink across all 49 format pairs offline via CGR", async () => {
    const abCgr = join(goldenDir, "addressbook.cgr.bin");
    const abBin = readGolden("addressbook.bin");
    const abCanon = readGolden("addressbook.canonical.bin");

    // Precompute AddressBook in every format
    const byFormat = new Map<WireFormat, Uint8Array>();
    for (const fmt of ALL_FORMATS) {
      const res = await execCliInMemory(
        ["convert", `binary:${fmt}`, abCgr, "AddressBook"],
        abBin,
      );
      expect(res.code).toBe(0);
      byFormat.set(fmt, res.stdout);
    }

    expect(byFormat.get("canonical")).toEqual(abCanon);
    expect(byFormat.get("packed")).toEqual(readGolden("addressbook.packed.bin"));

    // Convert every format -> every other format and verify canonical equivalence
    for (const from of ALL_FORMATS) {
      for (const to of ALL_FORMATS) {
        const args = ["convert", `${from}:${to}`];
        if (formatNeedsSchema(from) || formatNeedsSchema(to)) {
          args.push(abCgr, "AddressBook");
        }
        const src = byFormat.get(from)!;
        const step = await execCliInMemory(args, src);
        expect(step.code).toBe(0);

        // Normalize `step.stdout` back to canonical to assert lossless round-trip
        const toCanonArgs = ["convert", `${to}:canonical`];
        if (formatNeedsSchema(to)) {
          toCanonArgs.push(abCgr, "AddressBook");
        }
        const check = await execCliInMemory(toCanonArgs, step.stdout);
        expect(check.code).toBe(0);
        expect(check.stdout).toEqual(abCanon);
      }
    }

    // Multi-segment --segment-size=8 round-trip on KitchenSink extreme
    const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
    const ksBin = readGolden("dynamic-kitchen-extreme.bin");
    const ksCanon = canonicalizeFlat(ksBin);
    const multiSeg = await execCliInMemory(
      ["convert", "--segment-size=8", "binary:packed", ksCgr, "KitchenSink"],
      ksBin,
    );
    expect(multiSeg.code).toBe(0);
    const backToCanon = await execCliInMemory(
      ["convert", "packed:canonical"],
      multiSeg.stdout,
    );
    expect(backToCanon.code).toBe(0);
    expect(backToCanon.stdout).toEqual(ksCanon);

    // Reject non-canonical bytes when input format is canonical
    const nonCanon = new Uint8Array(16); // root null ptr + trailing unused zero word
    const badCanon = await execCliInMemory(
      ["convert", "canonical:binary"],
      nonCanon,
    );
    expect(badCanon.code).toBe(1);
  });

  test("evaluates constants, nested subscripts, and struct field defaults offline", async () => {
    const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");

    const magic = await execCliInMemory(["eval", ksCgr, "magicAnswer"]);
    expect(magic.code).toBe(0);
    expect(new TextDecoder().decode(magic.stdout)).toBe("9223372036854775807\n");

    const greet1 = await execCliInMemory(["eval", ksCgr, "greetingList[1]"]);
    expect(greet1.code).toBe(0);
    expect(new TextDecoder().decode(greet1.stdout)).toBe('"shalom"\n');

    const matElem = await execCliInMemory([
      "eval",
      ksCgr,
      "extremeConst.matrix[2][1]",
    ]);
    expect(matElem.code).toBe(0);
    expect(new TextDecoder().decode(matElem.stdout)).toBe("-2147483648\n");

    const fieldDefault = await execCliInMemory([
      "eval",
      "--short",
      ksCgr,
      "KitchenSink.defaultTag",
    ]);
    expect(fieldDefault.code).toBe(0);
    expect(new TextDecoder().decode(fieldDefault.stdout)).toBe(
      '(key = "preset", code = 99)\n',
    );

    const extCanon = await execCliInMemory([
      "eval",
      "-ocanonical",
      ksCgr,
      "extremeConst",
    ]);
    expect(extCanon.code).toBe(0);
    expect(extCanon.stdout).toEqual(
      canonicalizeFlat(readGolden("dynamic-kitchen-extreme.bin")),
    );

    // Errors: evaluating a struct type itself, out-of-bounds subscript, binary on scalar, invalid command flags
    expect((await execCliInMemory(["eval", ksCgr, "KitchenSink"])).code).toBe(1);
    expect((await execCliInMemory(["eval", ksCgr, "greetingList[9]"])).code).toBe(
      1,
    );
    expect(
      (await execCliInMemory(["eval", "-b", ksCgr, "magicAnswer"])).code,
    ).toBe(1);
    for (const badArgv of [
      ["encode", "--short", ksCgr, "KitchenSink"],
      ["encode", "--quiet", ksCgr, "KitchenSink"],
      ["encode", "--binary", ksCgr, "KitchenSink"],
      ["encode", "--flat", "--segment-size=4", ksCgr, "KitchenSink"],
      ["decode", "--segment-size=4", ksCgr, "KitchenSink"],
      ["decode", "--binary", ksCgr, "KitchenSink"],
      ["convert", "--packed", "binary:text", ksCgr, "KitchenSink"],
      ["convert", "--flat", "binary:text", ksCgr, "KitchenSink"],
      ["convert", "--binary", "binary:text", ksCgr, "KitchenSink"],
      ["eval", "--segment-size=4", ksCgr, "magicAnswer"],
      ["eval", "--quiet", ksCgr, "magicAnswer"],
      ["eval", "-b", "-p", ksCgr, "extremeConst"],
    ]) {
      expect((await execCliInMemory(badArgv)).code).toBe(1);
    }

    // --segment-size <n> uses fixed segment growth and preserves multi-segment packed framing
    const ksBin = readGolden("dynamic-kitchen-extreme.bin");
    const ksCanon = canonicalizeFlat(ksBin);
    const fixedSegBin = await execCliInMemory(
      ["convert", "--segment-size", "4", "binary:binary", ksCgr, "KitchenSink"],
      ksBin,
    );
    expect(fixedSegBin.code).toBe(0);
    const nSegs = loadU32(fixedSegBin.stdout, 0) + 1;
    expect(nSegs).toBeGreaterThan(4);
    const fixedSegPacked = await execCliInMemory(
      ["convert", "--segment-size", "4", "binary:packed", ksCgr, "KitchenSink"],
      ksBin,
    );
    expect(fixedSegPacked.code).toBe(0);
    const unpackedMulti = unpack(fixedSegPacked.stdout, { maxWords: 1_073_741_824 });
    expect(loadU32(unpackedMulti, 0) + 1).toBe(nSegs);
    expect(canonicalizeFlat(unpackedMulti)).toEqual(ksCanon);
  });

  test("handles multi-message encode/decode/convert streams and runs under Bun and Node", async () => {
    const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
    const twoText = new TextEncoder().encode(
      '# first\n(title = "one", i32 = 10)\n# second\n(title = "two", i32 = 20)\n',
    );

    const encPacked = await execCliInMemory(
      ["encode", "--packed", ksCgr, "KitchenSink"],
      twoText,
    );
    expect(encPacked.code).toBe(0);

    const toJson = await execCliInMemory(
      ["convert", "--short", "packed:json", ksCgr, "KitchenSink"],
      encPacked.stdout,
    );
    expect(toJson.code).toBe(0);
    const jsonLines = new TextDecoder()
      .decode(toJson.stdout)
      .trim()
      .split("\n");
    expect(jsonLines.length).toBe(2);
    expect(jsonLines[0]).toContain('"title":"one"');
    expect(jsonLines[1]).toContain('"title":"two"');

    const backText = await execCliInMemory(
      ["convert", "--short", "json:text", ksCgr, "KitchenSink"],
      toJson.stdout,
    );
    expect(backText.code).toBe(0);
    const textLines = new TextDecoder()
      .decode(backText.stdout)
      .trim()
      .split("\n");
    expect(textLines.length).toBe(2);

    // Subprocess smoke under Bun
    const bunProc = spawnSync(
      "bun",
      [cliBin, "decode", "--short", join(goldenDir, "addressbook.cgr.bin"), "AddressBook"],
      { input: readGolden("addressbook.bin") },
    );
    expect(bunProc.status).toBe(0);
    expect(bunProc.stdout.toString("utf-8")).toContain('name = "Alice"');

    // Subprocess smoke under Node (when dist/cli.js is built)
    if (hasNode) {
      if (!existsSync(join(here, "..", "dist", "cli.js"))) {
        const buildRes = spawnSync("bun", ["run", "--filter", "@haozeke/capnp", "build"], {
          cwd: repoRoot,
        });
        expect(buildRes.status).toBe(0);
      }
      const nodeProc = spawnSync(
        "node",
        [cliBin, "decode", "--short", join(goldenDir, "addressbook.cgr.bin"), "AddressBook"],
        { input: readGolden("addressbook.bin") },
      );
      expect(nodeProc.status).toBe(0);
      expect(nodeProc.stdout.toString("utf-8")).toBe(
        bunProc.stdout.toString("utf-8"),
      );
    }
  }, 60_000); // `capnp`, `bun`, and `node` exceed Bun's 5000 ms default on a slow CI runner.

  test.skipIf(!hasCapnp)(
    "text and JSON input are checked for plausibility like capnp unless convert --quiet",
    async () => {
      const schema = join(repoRoot, "schema/dynamic-kitchen.capnp");
      const latin1 = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
      const textCases: Array<[string, boolean]> = [
        ['\f(title = "a")', false],
        ['  \f# c\n(title = "a")', false],
        ['(\x01title = "a")', false],
        ['(title\x7f = "a")', false],
        ['(i32 = 1, \ftitle = "a")', false],
        ['(\ftitle = "a")', false],
        ['\xef\xbb\xbf(title = "a")', false],
        ["x", false],
        ['# \x80\n(title = "a")', true],
        ['\v\r\t\n(title = "a")', true],
        ['(title = "a\x01b", i32 = 1, \f)', true],
        [`(${" ".repeat(8191)}\x01title = "a")`, true],
      ];
      const jsonCases: Array<[string, boolean]> = [
        ['\f{"title":"a"}', false],
        ['\xef\xbb\xbf{"title":"a"}', false],
        ['\x00{"title":"a"}', false],
        ['{\x01"title":"a"}', false],
        ['{\x7f"title":"a"}', false],
        ['{\f"title":"a"}', false],
        ["x", false],
        ['{\x00"title":"a"}', true],
        ['\v{"title":"a"}', true],
        ['# c\n// d\n{"title":"a"}', true],
        ['/ x\n{"title":"a"}', true],
        ['{"title":"a\x01"}', true],
        [' \t\r\n{"title":"a"}', true],
        [`{${" ".repeat(8191)}\x01"title":"a"}`, true],
      ];
      const runs: Array<[string[], Array<[string, boolean]>, string, boolean]> = [
        [["encode", schema, "KitchenSink"], textCases, "text", true],
        [["convert", "text:binary", schema, "KitchenSink"], textCases, "text", true],
        [["convert", "--quiet", "text:binary", schema, "KitchenSink"], textCases, "text", false],
        [["convert", "json:binary", schema, "KitchenSink"], jsonCases, "json", true],
        [["convert", "--quiet", "json:binary", schema, "KitchenSink"], jsonCases, "json", false],
      ];
      for (const [args, cases, format, checked] of runs) {
        const sniff = `not in "${format}" format`;
        for (const [text, plausible] of cases) {
          const cpp = execCapnp(args, latin1(text));
          const ts = await execCliInMemory(args, latin1(text));
          const where = `${args.slice(0, -2).join(" ")} ${JSON.stringify(text)}`;
          expect([where, cpp.stderr.includes(sniff)]).toEqual([where, checked && !plausible]);
          expect([where, ts.stderr.includes(sniff)]).toEqual([where, checked && !plausible]);
          expect([where, ts.code]).toEqual([where, cpp.code]);
          expect([where, Buffer.from(ts.stdout).toString("hex")]).toEqual([
            where,
            Buffer.from(cpp.stdout).toString("hex"),
          ]);
        }
      }
    },
  );

  test.skipIf(!hasCapnp)(
    "text stdin preserves valid UTF-8 and raw invalid bytes",
    async () => {
      const schema = join(repoRoot, "schema/dynamic-kitchen.capnp");
      for (const bytes of [Uint8Array.of(0xc3, 0xa9), Uint8Array.of(0xff, 0x80, 0x61)]) {
        const input = new Uint8Array(12 + bytes.length);
        input.set(new TextEncoder().encode('(title = "'));
        input.set(bytes, 10);
        input.set(new TextEncoder().encode('")'), 10 + bytes.length);
        const args = ["encode", "--flat", schema, "KitchenSink"];
        const cpp = execCapnp(args, input);
        const ts = await execCliInMemory(args, input);
        expect(cpp.code).toBe(0);
        expect(ts.code).toBe(0);
        expect(ts.stdout).toEqual(cpp.stdout);
      }
    },
  );

  test.skipIf(!hasCapnp)("decode, convert and eval write raw Text bytes like capnp", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "capnp-cli-rawtext-"));
    try {
      const schema = join(tmpDir, "raw.capnp");
      writeFileSync(
        schema,
        [
          "@0xb1c2d3e4f5a69788;",
          "struct R { t @0 :Text; l @1 :List(Text); }",
          'const c :Text = "\\377\\200a";',
          'const s :R = (t = "\\377", l = ["\\300\\257", "ok", "\\357\\273\\277"]);',
        ].join("\n"),
      );
      for (const args of [
        ["eval", schema, "c"],
        ["eval", schema, "s"],
        ["eval", "--short", schema, "s"],
      ]) {
        const cpp = execCapnp(args);
        expect(cpp.code).toBe(0);
        expect(Buffer.from((await execCliInMemory(args)).stdout).toString("hex")).toBe(
          Buffer.from(cpp.stdout).toString("hex"),
        );
      }
      const bin = execCapnp(
        ["encode", schema, "R"],
        new TextEncoder().encode('(t = "a\\377b", l = ["\\355\\240\\200", "\\303\\251"])'),
      );
      expect(bin.code).toBe(0);
      for (const args of [
        ["decode", schema, "R"],
        ["decode", "--short", schema, "R"],
        ["convert", "binary:text", schema, "R"],
      ]) {
        const cpp = execCapnp(args, bin.stdout);
        expect(cpp.code).toBe(0);
        expect(Buffer.from((await execCliInMemory(args, bin.stdout)).stdout).toString("hex")).toBe(
          Buffer.from(cpp.stdout).toString("hex"),
        );
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasCapnp)(
    "differential parity against official capnp encode, decode, convert, and eval",
    async () => {
      const abSchemaPath = join(repoRoot, "schema/addressbook.capnp");
      const ksSchemaPath = join(repoRoot, "schema/dynamic-kitchen.capnp");
      const abBin = readGolden("addressbook.bin");

      // 1. decode (pretty, --short, --packed, --flat) against capnp decode
      for (const extraFlags of [[], ["--short"]] as const) {
        const ref = spawnSync(
          "capnp",
          ["decode", ...extraFlags, abSchemaPath, "AddressBook"],
          { input: abBin },
        );
        const ours = await execCliInMemory(
          ["decode", ...extraFlags, abSchemaPath, "AddressBook"],
          abBin,
        );
        expect(ours.code).toBe(0);
        expect(new TextDecoder().decode(ours.stdout)).toBe(
          ref.stdout.toString("utf-8"),
        );
      }

      // 2. encode (binary, --packed, --flat) byte-for-byte against capnp encode on AddressBook
      const abText = spawnSync("capnp", ["decode", abSchemaPath, "AddressBook"], {
        input: abBin,
      }).stdout;
      for (const flag of [[], ["--packed"], ["--flat"]] as const) {
        const ref = spawnSync(
          "capnp",
          ["encode", ...flag, abSchemaPath, "AddressBook"],
          { input: abText },
        );
        const ours = await execCliInMemory(
          ["encode", ...flag, abSchemaPath, "AddressBook"],
          new Uint8Array(abText),
        );
        expect(ours.code).toBe(0);
        expect(ours.stdout).toEqual(new Uint8Array(ref.stdout));
      }

      // 3. convert text/json/packed/canonical/flat differential matrix on KitchenSink & JsonCustom
      for (const [typeName, textLiteral] of [
        [
          "KitchenSink",
          '(flag = true, i64 = -9223372036854775808, u64 = 18446744073709551615, f32 = nan, f64 = -inf, title = "cli", raw = 0x"007fff", priority = critical, matrix = [[1, -2], [], [3]], meta = (author = "Grace", nested = (ok = false, score = inf)), detail = (detailId = 5, detailName = "d"))',
        ],
        [
          "JsonCustom",
          '(renamedField = "rf", hexBlob = 0x"deadbeef", b64Blob = "hello", flatTag = (key = "tk", code = -8), prio = critical, flatVariant = (key = "vk", code = 4), boxedUnion = (num = 9007199254740993))',
        ],
      ] as const) {
        const txtBytes = new TextEncoder().encode(textLiteral);

        for (const outFmt of [
          "canonical",
          "text",
          "json",
        ] as const) {
          const ref = spawnSync(
            "capnp",
            ["convert", `text:${outFmt}`, ksSchemaPath, typeName],
            { input: txtBytes },
          );
          expect(ref.status).toBe(0);
          const ours = await execCliInMemory(
            ["convert", `text:${outFmt}`, ksSchemaPath, typeName],
            txtBytes,
          );
          expect(ours.code).toBe(0);
          expect(ours.stdout).toEqual(new Uint8Array(ref.stdout));
        }

        // JSON -> canonical byte-exact parity
        const jsonBytes = (
          await execCliInMemory(
            ["convert", "text:json", ksSchemaPath, typeName],
            txtBytes,
          )
        ).stdout;
        const refJsonCanon = spawnSync(
          "capnp",
          ["convert", "json:canonical", ksSchemaPath, typeName],
          { input: jsonBytes },
        );
        expect(refJsonCanon.status).toBe(0);
        const oursJsonCanon = await execCliInMemory(
          ["convert", "json:canonical", ksSchemaPath, typeName],
          jsonBytes,
        );
        expect(oursJsonCanon.code).toBe(0);
        expect(oursJsonCanon.stdout).toEqual(new Uint8Array(refJsonCanon.stdout));
      }

      // 4. Multi-message packed stream parity
      const multiText = new TextEncoder().encode(
        '(people = [(id = 1, name = "A")])\n(people = [(id = 2, name = "B")])\n',
      );
      const refMultiPacked = spawnSync(
        "capnp",
        ["convert", "text:packed", abSchemaPath, "AddressBook"],
        { input: multiText },
      );
      const oursMultiPacked = await execCliInMemory(
        ["convert", "text:packed", abSchemaPath, "AddressBook"],
        multiText,
      );
      expect(oursMultiPacked.code).toBe(0);
      expect(oursMultiPacked.stdout).toEqual(new Uint8Array(refMultiPacked.stdout));

      const refMultiJson = spawnSync(
        "capnp",
        ["convert", "--short", "packed:json", abSchemaPath, "AddressBook"],
        { input: oursMultiPacked.stdout },
      );
      const oursMultiJson = await execCliInMemory(
        ["convert", "--short", "packed:json", abSchemaPath, "AddressBook"],
        oursMultiPacked.stdout,
      );
      expect(oursMultiJson.code).toBe(0);
      expect(new TextDecoder().decode(oursMultiJson.stdout)).toBe(
        refMultiJson.stdout.toString("utf-8"),
      );

      // 5. eval differential parity across expressions and output formats
      for (const [extraFlags, expr] of [
        [[], "extremeConst"],
        [["--short"], "extremeConst"],
        [["-ojson"], "extremeConst"],
        [["--short", "-ojson"], "extremeConst"],
        [["-ocanonical"], "extremeConst"],
        [[], "magicAnswer"],
        [[], "greetingList"],
        [["--short"], "greetingList"],
        [[], "greetingList[2]"],
        [[], "extremeConst.matrix[0][1]"],
        [[], "KitchenSink.defaultTag"],
        [[], "KitchenSink.i64"],
        [[], "KitchenSink.meta"],
        [[], "KitchenSink.meta.author"],
        [[], "KitchenSink.meta.nested.score"],
        [[], "KitchenSink.none"],
      ] as const) {
        const ref = spawnSync(
          "capnp",
          ["eval", ...extraFlags, ksSchemaPath, expr],
          { encoding: null },
        );
        expect(ref.status).toBe(0);
        const ours = await execCliInMemory([
          "eval",
          ...extraFlags,
          ksSchemaPath,
          expr,
        ]);
        expect(ours.code).toBe(0);
        expect(ours.stdout).toEqual(new Uint8Array(ref.stdout));
      }
    },
  );
});

describe("CLI empty input, multi-message flat, and eval annotations", () => {
  const abSchemaPath = join(repoRoot, "schema/addressbook.capnp");

  test.skipIf(!hasCapnp)(
    "empty stdin is Premature EOF unless --quiet",
    async () => {
      const cases: string[][] = [
        ["encode", abSchemaPath, "AddressBook"],
        ["decode", abSchemaPath, "AddressBook"],
        ["convert", "binary:flat", abSchemaPath, "AddressBook"],
        ["convert", "text:canonical", abSchemaPath, "AddressBook"],
      ];
      for (const args of cases) {
        const ref = execCapnp(args);
        const ours = await execCliInMemory(args);
        expect(ref.code).toBe(1);
        expect(ours.code).toBe(ref.code);
        expect(ours.stdout).toEqual(ref.stdout);
        expect(ref.stderr).toContain("Premature EOF");
        expect(ours.stderr).toContain("Premature EOF");
      }

      for (const args of [
        ["decode", "--quiet", abSchemaPath, "AddressBook"],
        ["convert", "--quiet", "binary:flat", abSchemaPath, "AddressBook"],
        ["convert", "--quiet", "text:json", abSchemaPath, "AddressBook"],
      ]) {
        const ref = execCapnp(args);
        const ours = await execCliInMemory(args);
        expect(ref.code).toBe(0);
        expect(ours.code).toBe(0);
        expect(ours.stdout).toEqual(ref.stdout);
        expect(ours.stdout.byteLength).toBe(0);
      }
    },
  );

  test.skipIf(!hasCapnp)(
    "stdin with only whitespace or comments fails like capnp, even with --quiet",
    async () => {
      const text = [" ", "\n", " \r\n\t\v", "# c\n", " # c\n # d", "#"];
      const json = [...text, "// c\n", " // c", "# a\n// b\n"];
      const cases: Array<[string[], string[]]> = [
        [["encode", abSchemaPath, "AddressBook"], text],
        [["convert", "text:binary", abSchemaPath, "AddressBook"], text],
        [["convert", "--quiet", "text:binary", abSchemaPath, "AddressBook"], text],
        [["convert", "json:binary", abSchemaPath, "AddressBook"], json],
        [["convert", "--quiet", "json:binary", abSchemaPath, "AddressBook"], json],
      ];
      for (const [args, inputs] of cases) {
        for (const input of inputs) {
          const stdin = new TextEncoder().encode(input);
          const ref = execCapnp(args, stdin);
          const ours = await execCliInMemory(args, stdin);
          expect({ input, args, code: ref.code, out: ref.stdout.byteLength }).toEqual({
            input,
            args,
            code: 1,
            out: 0,
          });
          expect({ input, args, code: ours.code, out: ours.stdout.byteLength }).toEqual({
            input,
            args,
            code: 1,
            out: 0,
          });
        }
      }
    },
  );

  test.skipIf(!hasCapnp)(
    "multi-message flat, canonical, and flat-packed streams match capnp",
    async () => {
      const one = readGolden("addressbook.bin");
      const two = new Uint8Array(one.byteLength * 2);
      two.set(one, 0);
      two.set(one, one.byteLength);
      for (const spec of ["binary:flat", "binary:canonical", "binary:flat-packed", "text:flat"]) {
        const input =
          spec === "text:flat"
            ? (() => {
                const text = execCapnp(
                  ["convert", "binary:text", abSchemaPath, "AddressBook"],
                  one,
                );
                expect(text.code).toBe(0);
                const both = new Uint8Array(text.stdout.byteLength * 2);
                both.set(text.stdout, 0);
                both.set(text.stdout, text.stdout.byteLength);
                return both;
              })()
            : two;
        const from = spec === "text:flat" ? "text:flat" : spec;
        const args = ["convert", from, abSchemaPath, "AddressBook"];
        const ref = execCapnp(args, input);
        const ours = await execCliInMemory(args, input);
        expect(ref.code).toBe(0);
        expect(ours.code).toBe(0);
        expect(ours.stdout).toEqual(ref.stdout);
        expect(ours.stdout.byteLength).toBeGreaterThan(one.byteLength);
      }
    },
  );

  test.skipIf(!hasCapnp)(
    "eval -ojson drops annotations and convert applies them",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "capnp-ann-"));
      const importRoot = join(dir, "imports");
      mkdirSync(join(importRoot, "capnp", "compat"), { recursive: true });
      // Distro capnproto 1.1.0 ships no standard schemas. `capnp eval` drops
      // annotations and still exits 0, but `capnp compile` and `capnp convert`
      // need /capnp/compat/json.capnp. This CLI compiles. Give both tools the
      // same import root, with the annotation ids the JSON codec looks up, so
      // the comparison does not depend on the distro layout.
      writeFileSync(
        join(importRoot, "capnp", "c++.capnp"),
        `@0xbdf87d7bb8304e81;
annotation namespace(file): Text;
`,
      );
      writeFileSync(
        join(importRoot, "capnp", "compat", "json.capnp"),
        `@0x8ef99297a43a5e34;
$import "/capnp/c++.capnp".namespace("capnp::json");
annotation name @0xfa5b1fd61c2e7c3d (field, enumerant, method, group, union) :Text;
annotation hex @0xf061e22f0ae5c7b5 (field) :Void;
`,
      );
      const schemaPath = join(dir, "ann.capnp");
      writeFileSync(
        schemaPath,
        `@0x8a1b2c3d4e5f6071;
using Json = import "/capnp/compat/json.capnp";
struct Box {
  renamed @0 :Text $Json.name("renamed_field");
  blob @1 :Data $Json.hex;
}
const sample :Box = (renamed = "hi", blob = 0x"dead");
`,
      );
      const withImport = (args: string[]): string[] => [`-I${importRoot}`, ...args];
      try {
        const text = new TextEncoder().encode(
          '(renamed = "hi", blob = 0x"dead")\n',
        );
        const cases: { args: string[]; stdin?: Uint8Array }[] = [
          { args: withImport(["eval", "-ojson", schemaPath, "sample"]) },
          { args: withImport(["eval", "--short", "-ojson", schemaPath, "sample"]) },
          {
            args: withImport(["convert", "text:json", schemaPath, "Box"]),
            stdin: text,
          },
          {
            args: withImport(["convert", "--short", "text:json", schemaPath, "Box"]),
            stdin: text,
          },
        ];
        for (const c of cases) {
          const ref = execCapnp(c.args, c.stdin);
          const ours = await execCliInMemory(c.args, c.stdin);
          expect(ref.code).toBe(0);
          expect(ours.code).toBe(0);
          expect(ours.stdout).toEqual(ref.stdout);
        }
        const evalJson = new TextDecoder().decode(
          (await execCliInMemory(withImport(["eval", "-ojson", schemaPath, "sample"])))
            .stdout,
        );
        const convertJson = new TextDecoder().decode(
          (
            await execCliInMemory(
              withImport(["convert", "text:json", schemaPath, "Box"]),
              text,
            )
          ).stdout,
        );
        expect(evalJson).toContain('"renamed"');
        expect(evalJson).not.toContain("renamed_field");
        expect(convertJson).toContain("renamed_field");
        expect(convertJson).toContain('"dead"');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("CLI options and invalid text input follow capnp", () => {
  const usage = (program: string, message: string) =>
    `${program}: ${message}\nTry '${program} --help' for more information.`;
  const kitchen = join(repoRoot, "schema/dynamic-kitchen.capnp");

  test("rejects -h, -q, -v and other bad options with capnp's usage errors", async () => {
    const cases: Array<[string[], string]> = [
      [["-h"], usage("capnp-ts", "-h: unrecognized option")],
      [["-q"], usage("capnp-ts", "-q: unrecognized option")],
      [["-v"], usage("capnp-ts", "-v: unrecognized option")],
      [["-hqv"], usage("capnp-ts", "-h: unrecognized option")],
      [["-qv", "encode", kitchen, "KitchenSink"], usage("capnp-ts", "-q: unrecognized option")],
      [["encode", "-h", kitchen, "KitchenSink"], usage("capnp-ts encode", "-h: unrecognized option")],
      [["encode", "-q", kitchen, "KitchenSink"], usage("capnp-ts encode", "-q: unrecognized option")],
      [["decode", "-v", kitchen, "KitchenSink"], usage("capnp-ts decode", "-v: unrecognized option")],
      [["decode", "-pq", kitchen, "KitchenSink"], usage("capnp-ts decode", "-q: unrecognized option")],
      [["convert", "binary:text", "-h"], usage("capnp-ts convert", "-h: unrecognized option")],
      [["eval", "-v", kitchen, "magicAnswer"], usage("capnp-ts eval", "-v: unrecognized option")],
      [["--flat", "encode", kitchen, "KitchenSink"], usage("capnp-ts", "--flat: unrecognized option")],
      [["encode", "--help=1"], usage("capnp-ts encode", "--help: unrecognized option")],
      [["encode", "--flat=1"], usage("capnp-ts encode", "--flat: option does not accept an argument")],
      [["encode", "-I"], usage("capnp-ts encode", "-I: missing argument")],
      [["eval", "-bo"], usage("capnp-ts eval", "-o: missing argument")],
      [["eval", "-oxx"], usage("capnp-ts eval", "-o xx: unknown format: xx")],
      [["eval", "-p", "-b"], usage("capnp-ts eval", "-b: cannot be used with --packed")],
      [
        ["encode", "--flat", "--segment-size", "4"],
        usage("capnp-ts encode", "--segment-size=4: cannot be used with --flat"),
      ],
      [["convert", "--segment-size=08"], usage("capnp-ts convert", "--segment-size=08: not an integer")],
      [[], usage("capnp-ts", "missing command")],
      [["foo"], usage("capnp-ts", "foo: unknown command")],
      [["encode", kitchen], usage("capnp-ts encode", "missing argument <type>")],
      [["decode", kitchen, "KitchenSink", "x"], usage("capnp-ts decode", "x: too many arguments")],
    ];
    for (const [argv, stderr] of cases) {
      const ts = await execCliInMemory(argv);
      expect([argv, ts.code, ts.stdout.byteLength, ts.stderr]).toEqual([argv, 1, 0, stderr]);
      if (hasCapnp) {
        const cpp = execCapnp(argv);
        expect([argv, cpp.code, cpp.stdout.byteLength, cpp.stderr]).toEqual([
          argv,
          1,
          0,
          `${stderr.replaceAll("capnp-ts", "capnp")}\n`,
        ]);
      }
    }

    const text = new TextEncoder().encode("(i8 = 5)");
    for (const argv of [
      ["encode", "--segment-size=4", "--flat", kitchen, "KitchenSink"],
      ["encode", "--segment-size=0x400", kitchen, "KitchenSink"],
      ["--verbose", "encode", "--verbose", kitchen, "KitchenSink"],
      ["encode", "-pI", repoRoot, kitchen, "KitchenSink"],
    ]) {
      const ts = await execCliInMemory(argv, text);
      expect([argv, ts.code, ts.stderr]).toEqual([argv, 0, ""]);
      if (hasCapnp) {
        const cpp = execCapnp(argv, text);
        expect([argv, cpp.code]).toEqual([argv, 0]);
        expect([argv, Buffer.from(ts.stdout).toString("hex")]).toEqual([
          argv,
          Buffer.from(cpp.stdout).toString("hex"),
        ]);
      }
    }
  });

  test("writes each text message and then capnp's error block for a bad value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capnp-ts-text-errors-"));
    try {
      const schema = join(dir, "v.capnp");
      writeFileSync(schema, "@0xe1a2b3c4d5e6f701;\nstruct V { values @0 :List(Void); }\n");
      const block = (description: string) =>
        [
          "*** ERROR CONVERTING PREVIOUS MESSAGE ***",
          "The following error occurred while converting the message above.",
          "This probably means the input data is invalid/corrupted.",
          `Exception description: ${description}`,
          "Code location: (capnp text input):1",
          "*** END ERROR ***",
        ].join("\n");
      const cases: Array<[string, string, string]> = [
        [
          "(values = [void, 1, void])",
          "00000000000001000100000018000000",
          block("17-18: Type mismatch; expected Void."),
        ],
        [
          "(values = [1])\n(values = [void])",
          "0000000000000100010000000800000000000000000001000100000008000000",
          block("11-12: Type mismatch; expected Void."),
        ],
      ];
      for (const [input, hex, stderr] of cases) {
        const argv = ["encode", "--flat", schema, "V"];
        const stdin = new TextEncoder().encode(input);
        const ts = await execCliInMemory(argv, stdin);
        expect([input, ts.code, Buffer.from(ts.stdout).toString("hex"), ts.stderr]).toEqual([
          input,
          1,
          hex,
          stderr,
        ]);
        if (hasCapnp) {
          const cpp = execCapnp(argv, stdin);
          expect([input, cpp.code, Buffer.from(cpp.stdout).toString("hex"), cpp.stderr]).toEqual([
            input,
            1,
            hex,
            `${stderr}\n`,
          ]);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasCapnp)(
    "keeps converting after a bad text value, with the bytes and errors of capnp",
    async () => {
      const recoverable = [
        "(meta = 3)",
        "(meta = (revision = 2, nested = 1))",
        "(source = 1)",
        "(i8 = 999)",
        "(u8 = -1)",
        "(i64 = -9223372036854775809)",
        "(u64 = 18446744073709551617)",
        "(f64 = -0)",
        "(voids = [void, 1, void])",
        "(tags = [5, (key = \"k\")])",
        "(matrix = [[1], 2, [3]])",
        "(flags = [true, 1])",
        "(priorities = [high, 1])",
        "(nope = 1, i8 = 2)",
        "(5, i8 = 2)",
        "(none = void, note = \"both\")",
        "(i8 = 1)(i8 = 999)(i8 = 3)",
        "(i8 = 1)\n(nope = 1)\n(i8 = 3)",
      ];
      const fatal = ["(i8 = 1)(priority = blue)(i8 = 3)", "(i8 = 1)(i8 = 2) junk"];
      const args = ["encode", kitchen, "KitchenSink"];
      for (const input of [...recoverable, ...fatal]) {
        const stdin = new TextEncoder().encode(input);
        const cpp = execCapnp(args, stdin);
        const ts = await execCliInMemory(args, stdin);
        expect([input, ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
          input,
          cpp.code,
          Buffer.from(cpp.stdout).toString("hex"),
        ]);
        // A fatal error makes capnp print a stack trace, so only compare the rest.
        if (recoverable.includes(input)) {
          expect([input, ts.stderr === "" ? "" : `${ts.stderr}\n`]).toEqual([input, cpp.stderr]);
        }
      }
    },
  );

  test.skipIf(!hasCapnp)(
    "convert keeps the struct when base64 data is a list",
    async () => {
      const schema = join(repoRoot, "schema/dynamic-kitchen.capnp");
      const stdin = new TextEncoder().encode('{"renamed_field":"hi","b64Blob":[]}');
      const args = ["convert", "json:binary", schema, "JsonCustom"];
      const cpp = execCapnp(args, stdin);
      const ts = await execCliInMemory(args, stdin);
      expect([ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
        cpp.code,
        Buffer.from(cpp.stdout).toString("hex"),
      ]);
      expect(ts.stderr === "" ? "" : `${ts.stderr}\n`).toBe(cpp.stderr);
    },
  );

  test("convert keeps the struct when base64 data is an object", async () => {
    const cgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
    const stdin = new TextEncoder().encode('{"renamed_field":"hi","b64Blob":{}}');
    const ts = await execCliInMemory(["convert", "json:binary", cgr, "JsonCustom"], stdin);
    const layoutError =
      "*** ERROR CONVERTING PREVIOUS MESSAGE ***\n" +
      "The following error occurred while converting the message above.\n" +
      "This probably means the input data is invalid/corrupted.\n" +
      "Exception description: expected ref->listRef.elementSize() == ElementSize::BYTE [(can't stringify) == (can't stringify)]; Schema mismatch: Message contains list pointer of non-bytes where text was expected.\n" +
      "Code location: capnp/layout.c++:2468\n" +
      "*** END ERROR ***";
    expect(ts.code).toBe(1);
    expect(ts.stdout.byteLength).toBe(88);
    expect(ts.stderr).toBe(layoutError);
    const root = DynamicStruct.fromMessage(
      Message.fromFlat(ts.stdout),
      SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin")).resolveStruct("JsonCustom"),
    );
    expect(root.get("renamedField").asText()).toBe("hi");
    expect(root.get("b64Blob").asData()).toEqual(new Uint8Array());
    if (hasCapnp) {
      const cpp = execCapnp(
        ["convert", "json:binary", join(repoRoot, "schema/dynamic-kitchen.capnp"), "JsonCustom"],
        stdin,
      );
      expect([cpp.code, Buffer.from(cpp.stdout).toString("hex"), cpp.stderr]).toEqual([
        1,
        Buffer.from(ts.stdout).toString("hex"),
        `${layoutError}\n`,
      ]);
    }
  });
});

describe("eval -o json goldens from capnp 1.6.1", () => {
  const unionCgr = join(goldenDir, "eval-unions.cgr.bin");
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
  const cases: [string, string][] = [
    [ksCgr, "extremeConst"],
    ...[
      "emptyDefault",
      "unsetArms",
      "numArm",
      "tagArm",
      "groupArm",
      "voidArm",
      "nested",
      "custom",
      "customFlat",
      "customEmpty",
    ].map((c): [string, string] => [unionCgr, c]),
  ];

  for (const [cgr, name] of cases) {
    for (const short of [false, true]) {
      test(`${name}${short ? " --short" : ""} matches byte for byte`, async () => {
        const argv = ["eval", ...(short ? ["--short"] : []), "-ojson", cgr, name];
        const ours = await execCliInMemory(argv);
        expect(ours.code).toBe(0);
        const golden = readGolden(`eval-json/${name}${short ? ".short" : ""}.json`);
        expect(new TextDecoder().decode(ours.stdout)).toBe(new TextDecoder().decode(golden));
        expect(ours.stdout).toEqual(golden);
      });
    }
  }
});

describe("input plausibility like capnp 1.6.1", () => {
  const abCgr = join(goldenDir, "addressbook.cgr.bin");
  const bytes = (...b: number[]) => Uint8Array.from(b);
  const emptyRoot = bytes(0, 0, 0, 0, 1, 0, 0, 0, 0xfc, 0xff, 0xff, 0xff, 0, 0, 0, 0);
  const wrongTypeFlat = bytes(0, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  const typeWarning =
    "*** WARNING ***\n" +
    "The input data does not appear to be the type that you specified.  I'll try\n" +
    "to parse it anyway, but if it doesn't look right, please verify that you\n" +
    "have the right type.  Use --quiet to suppress this warning.\n" +
    "*** END WARNING ***";

  test("rejects a binary empty-struct root and suggests flat", async () => {
    const r = await execCliInMemory(["convert", "binary:json", abCgr, "AddressBook"], emptyRoot);
    expect(r.code).toBe(1);
    expect(r.stdout.byteLength).toBe(0);
    expect(r.stderr).toBe(
      `capnp-ts convert: The input is not in "binary" format. It looks like it is in "flat" format. Try that instead.\nTry 'capnp-ts convert --help' for more information.`,
    );
  });

  test("--quiet skips the check", async () => {
    const r = await execCliInMemory(["decode", "--quiet", abCgr, "AddressBook"], emptyRoot);
    expect(r.code).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toBe("()\n");
  });

  test("text input names the format it resembles", async () => {
    const r = await execCliInMemory(
      ["convert", "text:binary", abCgr, "AddressBook"],
      new TextEncoder().encode("hello"),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      `capnp-ts convert: The input is not in "text" format. It looks like it is in "binary" format. Try that instead.\nTry 'capnp-ts convert --help' for more information.`,
    );
  });

  test("a zero byte literal in packed input is impossible", async () => {
    const r = await execCliInMemory(
      ["convert", "flat-packed:text", abCgr, "AddressBook"],
      bytes(1, 0, 0, 0, 0, 0, 0, 0),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toBe(
      `capnp-ts convert: The input is not in "flat-packed" format. It looks like it is in "binary" format. Try that instead.\nTry 'capnp-ts convert --help' for more information.`,
    );
  });

  test("a root of the wrong size warns and still converts", async () => {
    const r = await execCliInMemory(["convert", "flat:text", abCgr, "AddressBook"], wrongTypeFlat);
    expect(r.code).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toBe("()\n");
    expect(r.stderr).toBe(typeWarning);
  });

  test("an implausible flat root warns before the read fails", async () => {
    const r = await execCliInMemory(
      ["convert", "flat:json", abCgr, "AddressBook"],
      bytes(0, 0, 0, 0, 0, 8, 1, 0),
    );
    expect(r.code).toBe(1);
    expect(r.stderr.split("\n").slice(0, 6).join("\n")).toBe(
      "*** WARNING ***\n" +
        'The input data does not appear to be in "flat" format. It\n' +
        'looks like it may be in "binary" format. I\'ll try to parse\n' +
        'it in "flat" format as you requested, but if it doesn\'t work,\n' +
        'try "flat" instead. Use --quiet to suppress this warning.\n' +
        "*** END WARNING ***",
    );
  });

  test.skipIf(!hasCapnp)("matches live capnp on stdout and exit code", async () => {
    const schemaPath = join(repoRoot, "schema", "addressbook.capnp");
    const cases: [string[], Uint8Array][] = [
      [["convert", "binary:json"], emptyRoot],
      [["decode", "--quiet"], emptyRoot],
      [["convert", "flat:text"], wrongTypeFlat],
      [["convert", "text:binary"], new TextEncoder().encode("hello")],
      [["convert", "flat-packed:text"], bytes(1, 0, 0, 0, 0, 0, 0, 0)],
    ];
    for (const [args, input] of cases) {
      const live = execCapnp([...args, schemaPath, "AddressBook"], input);
      const ours = await execCliInMemory([...args, abCgr, "AddressBook"], input);
      expect({ args, code: ours.code, stdout: [...ours.stdout] }).toEqual({
        args,
        code: live.code,
        stdout: [...live.stdout],
      });
    }
  });
});

describe("text output of corrupt AnyPointer fields", () => {
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
  // `Envelope.payload` points 320 words past the segment and the second
  // `items` entry claims 768 pointers.
  const input = Uint8Array.from([
    0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0,
    1, 0, 0, 0, 0x17, 0, 0, 0, 8, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3,
  ]);
  const expected =
    "( payload = <opaque pointer>,\n" +
    "  items = [\n" +
    "    (),\n" +
    "    (value = <opaque pointer>) ] )\n";

  test("prints <opaque pointer> without following the pointer", async () => {
    const r = await execCliInMemory(["decode", ksCgr, "Envelope"], input);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toBe(expected);
  });

  test.skipIf(!hasCapnp)("matches live capnp", () => {
    const live = execCapnp(
      ["decode", join(repoRoot, "schema", "dynamic-kitchen.capnp"), "Envelope"],
      input,
    );
    expect(live.code).toBe(0);
    expect(new TextDecoder().decode(live.stdout)).toBe(expected);
  });
});

describe("pointer null checks like capnp 1.6.1", () => {
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
  const outOfBounds =
    "This usually indicates that the input data was corrupted, used a different encoding " +
    "than specified (e.g. packed vs. non-packed), or was not a Cap'n Proto message to begin " +
    "with. Note that this error is NOT due to a schema mismatch; the input is invalid " +
    "regardless of schema.";

  // An `Envelope` root whose `payload` pointer word is `payload`; word 4 can
  // serve as a far pointer landing pad.
  function envelope(payload: bigint, pad = 0n): Uint8Array {
    const words = [0x0003000000000000n, 0n, payload, 0n, pad, 0n];
    const out = new Uint8Array(8 + words.length * 8);
    const view = new DataView(out.buffer);
    view.setUint32(4, words.length, true);
    words.forEach((w, i) => view.setBigUint64(8 + i * 8, w, true));
    return out;
  }

  const recovered: [string, Uint8Array, string, number][] = [
    [
      "an unknown other pointer",
      envelope(0x67n),
      "expected ptr->isCapability(); unknown pointer type",
      2779,
    ],
    [
      "a far pointer to an unknown segment",
      envelope(0x500000002n),
      "expected segment != nullptr [0 != nullptr]; Message contains far pointer to unknown segment.",
      580,
    ],
    [
      "an out-of-bounds far pointer",
      envelope(0x1f42n),
      `expected boundsCheck(segment, ptr, padWords); Message contains out-of-bounds far pointer. ${outOfBounds}`,
      587,
    ],
    [
      "a double-far pad in an unknown segment",
      envelope(0x26n, 0x500000002n),
      "expected newSegment != nullptr [0 != nullptr]; Message contains double-far pointer to unknown segment.",
      606,
    ],
    [
      "a double-far pad that is no far pointer",
      envelope(0x26n),
      "expected pad->kind() == WirePointer::FAR [0 == 2]; Second word of double-far pad must be far pointer.",
      610,
    ],
    ["a far pointer landing on a far pointer", envelope(0x12n), "far pointer not followed?", 2773],
  ];

  for (const [name, input, description, line] of recovered) {
    test(`${name} prints as null, then reports the error`, async () => {
      const r = await execCliInMemory(["convert", "binary:text", ksCgr, "Envelope"], input);
      expect(r.code).toBe(1);
      expect(new TextDecoder().decode(r.stdout)).toBe("()\n");
      expect(r.stderr).toBe(
        "*** ERROR CONVERTING PREVIOUS MESSAGE ***\n" +
          "The following error occurred while converting the message above.\n" +
          "This probably means the input data is invalid/corrupted.\n" +
          `Exception description: ${description}\n` +
          `Code location: capnp/layout.c++:${line}\n` +
          "*** END ERROR ***",
      );
    });
  }

  for (const [name, input] of [
    ["a capability", envelope(3n)],
    ["a far pointer landing on a zero word", envelope(0x22n)],
  ] as [string, Uint8Array][]) {
    test(`${name} is not null`, async () => {
      const r = await execCliInMemory(["convert", "binary:text", ksCgr, "Envelope"], input);
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(new TextDecoder().decode(r.stdout)).toBe("( payload = <opaque pointer> )\n");
    });
  }

  test("a reader without a handler throws", () => {
    const msg = Message.fromFlat(envelope(0x67n));
    expect(() => msg.root().isNullP(1)).toThrow("unknown pointer type");
  });

  test.skipIf(!hasCapnp)("matches live capnp", async () => {
    const schemaPath = join(repoRoot, "schema", "dynamic-kitchen.capnp");
    const inputs = [...recovered.map((c) => c[1]), envelope(3n), envelope(0x22n)];
    for (const to of ["text", "json"]) {
      for (const input of inputs) {
        const live = execCapnp(["convert", `binary:${to}`, schemaPath, "Envelope"], input);
        const ours = await execCliInMemory(["convert", `binary:${to}`, ksCgr, "Envelope"], input);
        expect({ to, code: ours.code, stdout: [...ours.stdout] }).toEqual({
          to,
          code: live.code,
          stdout: [...live.stdout],
        });
        if (live.stderr.startsWith("*** ERROR CONVERTING")) {
          expect(`${ours.stderr}\n`).toBe(live.stderr);
        }
      }
    }
  });
});

describe("capabilities without a capability context like capnp 1.6.1", () => {
  const capCgr = join(goldenDir, "capability-fields.cgr.bin");
  const noContext =
    "capnp-ts: expected brokenCapFactory != nullptr [0 != nullptr]; Trying to read capabilities " +
    "without ever having created a capability context.  To read capabilities from a message, " +
    "you must imbue it with CapReaderContext, or use the Cap'n Proto RPC system.";

  // A `CapHolder` root with the given pointer words; word 5 is spare.
  function holder(ptrs: bigint[], spare = 0n): Uint8Array {
    const words = [0x0004000000000000n, ...ptrs, spare];
    const out = new Uint8Array(8 + words.length * 8);
    const view = new DataView(out.buffer);
    view.setUint32(4, words.length, true);
    words.forEach((w, i) => view.setBigUint64(8 + i * 8, w, true));
    return out;
  }
  const capField = holder([0n, 3n, 0n, 0n]);
  const capList = holder([0n, 0n, 0x0000000e00000005n, 0n], 3n);
  const capabilityField = holder([0n, 0n, 0n, 3n]);

  for (const [name, input] of [
    ["an interface field", capField],
    ["a list of interfaces", capList],
  ] as [string, Uint8Array][]) {
    test(`decode fails on ${name}`, async () => {
      const r = await execCliInMemory(["decode", capCgr, "CapHolder"], input);
      expect(r.code).toBe(1);
      expect(r.stdout.byteLength).toBe(0);
      expect(r.stderr).toBe(noContext);
    });
  }

  test("a `Capability` field still prints as an opaque pointer", async () => {
    const r = await execCliInMemory(["decode", capCgr, "CapHolder"], capabilityField);
    expect(r.code).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toBe("(any = <opaque pointer>)\n");
  });

  test("eval of an interface field fails", async () => {
    for (const short of [[], ["--short"]]) {
      const r = await execCliInMemory(["eval", ...short, capCgr, "CapHolder.ping"]);
      expect(r.code).toBe(1);
      expect(r.stdout.byteLength).toBe(0);
      expect(r.stderr).toBe(noContext);
    }
  });

  test("TextCodec prints capabilities by default", () => {
    const schema = SchemaLoader.fromCgr(readGolden("capability-fields.cgr.bin")).resolveStruct("CapHolder");
    const reader = DynamicStruct.fromMessage(Message.fromFlat(capField), schema);
    expect(new TextCodec().encode(reader)).toBe("(ping = <external capability>)");
  });

  test.skipIf(!hasCapnp)("matches live capnp", async () => {
    const schemaPath = join(repoRoot, "schema", "capability-fields.capnp");
    for (const input of [capField, capList, capabilityField]) {
      const live = execCapnp(["decode", schemaPath, "CapHolder"], input);
      const ours = await execCliInMemory(["decode", capCgr, "CapHolder"], input);
      expect({ code: ours.code, stdout: [...ours.stdout] }).toEqual({
        code: live.code,
        stdout: [...live.stdout],
      });
    }
    const live = execCapnp(["eval", schemaPath, "CapHolder.ping"]);
    expect(live.code).toBe(1);
    expect(live.stderr).toContain(noContext.slice("capnp-ts: ".length));
  });
});

describe("read limits lifted like the capnp tool", () => {
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
  const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

  // `KitchenSink.voids` claims 400 million elements in a 10-word message.
  async function amplifiedVoids(): Promise<Uint8Array> {
    const enc = await execCliInMemory(
      ["encode", ksCgr, "KitchenSink"],
      new TextEncoder().encode("(voids = [void])"),
    );
    const msg = enc.stdout.slice();
    const view = new DataView(msg.buffer);
    for (let at = 8; at + 8 <= msg.byteLength; at += 8) {
      if ((view.getUint32(at, true) & 3) === 1 && view.getUint32(at + 4, true) === 1 << 3) {
        view.setUint32(at + 4, (400_000_000 << 3) >>> 0, true);
      }
    }
    return msg;
  }

  // `Envelope.payload` holds a chain of 300 single-pointer structs.
  function deepEnvelope(): Uint8Array {
    const words = [0x0003000000000000n, 0n, 0x0001000000000004n, 0n];
    for (let i = 0; i < 300; i++) words.push(i < 299 ? 0x0001000000000000n : 0n);
    const out = new Uint8Array(8 + words.length * 8);
    const view = new DataView(out.buffer);
    view.setUint32(4, words.length, true);
    words.forEach((w, i) => view.setBigUint64(8 + i * 8, w, true));
    return out;
  }

  const cases: [string, () => Promise<Uint8Array> | Uint8Array, string, string, string][] = [
    ["amplified List(Void)", amplifiedVoids, "KitchenSink", "canonical", "38668259e8b36651451cfb5a6c1206d6b477b3cc064b9c089dddd097d3550a6f"],
    ["amplified List(Void)", amplifiedVoids, "KitchenSink", "flat", "c14d72acd808e8b0a20de8f487858b8bf2709c812ef39f6f59cc6f48ccdc9641"],
    ["300-level nesting", deepEnvelope, "Envelope", "canonical", "0aabe8c9cd1ce081327c4e9010c066ee0d083879a630cf049076dd5ac409c6d0"],
    ["300-level nesting", deepEnvelope, "Envelope", "flat", "fe25555763090c8c6913c871a58c18696e57d76d1210a47bd84accae1fc25cab"],
    ["300-level nesting", deepEnvelope, "Envelope", "binary", "455cb8367961c7e17ae3c542b64225db1f15267c4f96e045879f61448c86b611"],
    ["300-level nesting", deepEnvelope, "Envelope", "text", "f47cb8241e8f38828db086379153fe9cdaaa5e37831fb18903cdda2d2fbad48a"],
  ];

  for (const [name, input, type, to, digest] of cases) {
    test(`${name} converts to ${to} as capnp writes it`, async () => {
      const r = await execCliInMemory(["convert", `binary:${to}`, ksCgr, type], await input());
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(sha256(r.stdout)).toBe(digest);
    });
  }

  test.skipIf(!hasCapnp)("digests match live capnp", async () => {
    const schemaPath = join(repoRoot, "schema", "dynamic-kitchen.capnp");
    for (const [, input, type, to, digest] of cases) {
      const live = execCapnp(["convert", `binary:${to}`, schemaPath, type], await input());
      expect({ to, code: live.code, digest: sha256(live.stdout) }).toEqual({ to, code: 0, digest });
    }
  });

  // Deepest `Expression` chain `capnp` 1.6.1 accepts as JSON (codec nesting
  // 64). `KitchenSink.voids` of 8Mi+1 nulls is a List(Void) whose read passes
  // the default 8Mi traversal budget only when the CLI lifts it.
  function expressionChain(levels: number): Uint8Array {
    let body = '{"literal":1.5}';
    for (let i = 0; i < levels; i++) body = `{"op":"add","params":[${body}]}`;
    return new TextEncoder().encode(body);
  }

  function amplifiedVoidJson(): Uint8Array {
    const count = 8 * 1024 * 1024 + 1;
    const chunks: string[] = ['{"voids":['];
    const block = "null,".repeat(100_000);
    let left = count;
    while (left > 1) {
      const take = Math.min(100_000, left - 1);
      chunks.push(take === 100_000 ? block : "null,".repeat(take));
      left -= take;
    }
    chunks.push("null]}");
    return new TextEncoder().encode(chunks.join(""));
  }

  const jsonInputs: {
    name: string;
    tsSchema: string;
    cppSchema: string;
    type: string;
    input: () => Uint8Array;
    digests: { flat: string; binary: string };
  }[] = [
    {
      name: "31-level struct chain",
      tsSchema: join(repoRoot, "schema", "calculator.capnp"),
      cppSchema: join(repoRoot, "schema", "calculator.capnp"),
      type: "Expression",
      input: () => expressionChain(31),
      digests: {
        flat: "85b7815b61808d717438a5a71314e14c3b7b80744c19e6a9f701b6349fb8a1a6",
        binary: "95c299b163278d5972f92c5698b7413379b8db11ca5a2c1bbb99cdca17d72e45",
      },
    },
    {
      name: "amplified List(Void)",
      tsSchema: ksCgr,
      cppSchema: join(repoRoot, "schema", "dynamic-kitchen.capnp"),
      type: "KitchenSink",
      input: amplifiedVoidJson,
      digests: {
        flat: "d77e360f32d07807581e0cfab5de07e822f7a81b59e338f0773ed7f75fc6c728",
        binary: "b1da323db5dea1b90b05ecee4552dece93911ec0852419ad5142d72bce726ea1",
      },
    },
  ];

  for (const spec of jsonInputs) {
    for (const to of ["flat", "binary"] as const) {
      test(`${spec.name} json input converts to ${to} as capnp writes it`, async () => {
        const stdin = spec.input();
        const r = await execCliInMemory(
          ["convert", `json:${to}`, spec.tsSchema, spec.type],
          stdin,
        );
        expect(r.stderr).toBe("");
        expect(r.code).toBe(0);
        expect(sha256(r.stdout)).toBe(spec.digests[to]);
        if (hasCapnp) {
          const live = execCapnp(
            ["convert", `json:${to}`, spec.cppSchema, spec.type],
            stdin,
          );
          expect(live.code).toBe(0);
          expect(Buffer.from(r.stdout)).toEqual(Buffer.from(live.stdout));
        }
      }, 60_000);
    }
  }
});

describe("bit list copies like capnp 1.6.1", () => {
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");
  const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

  // `KitchenSink.flags` is `[true, false, true]` with the five unused bits of its byte set.
  async function dirtyFlags(): Promise<Uint8Array> {
    const enc = await execCliInMemory(
      ["encode", ksCgr, "KitchenSink"],
      new TextEncoder().encode("(flags = [true, false, true])"),
    );
    expect(enc.code).toBe(0);
    const msg = enc.stdout.slice();
    const view = new DataView(msg.buffer);
    let hits = 0;
    for (let at = 8; at + 8 <= msg.byteLength; at += 8) {
      if ((view.getUint32(at, true) & 3) === 1 && view.getUint32(at + 4, true) === ((3 << 3) | 1)) {
        const body = at + 8 + (view.getInt32(at, true) >> 2) * 8;
        expect(msg[body]).toBe(0x05);
        msg[body]! |= 0xf8;
        hits++;
      }
    }
    expect(hits).toBe(1);
    return msg;
  }

  const cases: [string, string][] = [
    ["binary", "fa109b17d0a3d3973cf8d0f4756e73216e9a2f2dcccad09b594cc6a3bd94e587"],
    ["canonical", "e26c86611341c116c98b4341f67dec722886c05fa3802f117901ae6aa6e385e1"],
    ["flat", "d9b65b28dd0d6c3d60efb24fd152f1e8483125dcdb26c50b5ce5c9e6fb8a62d3"],
    ["packed", "fc93b1d1b207b665a3a9acbc5e07e682e5ce58b1e1529b144568d2ea4096bc63"],
    ["flat-packed", "ee8664d6b56fd6a8cfc75aee5e85cc144c8bb006d656b36ddde16466ad88e2e2"],
  ];

  for (const [to, digest] of cases) {
    test(`converting to ${to} clears the unused bits`, async () => {
      const r = await execCliInMemory(["convert", `binary:${to}`, ksCgr, "KitchenSink"], await dirtyFlags());
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      expect(sha256(r.stdout)).toBe(digest);
    });
  }

  test.skipIf(!hasCapnp)("digests match live capnp", async () => {
    const schemaPath = join(repoRoot, "schema", "dynamic-kitchen.capnp");
    for (const [to, digest] of cases) {
      const live = execCapnp(["convert", `binary:${to}`, schemaPath, "KitchenSink"], await dirtyFlags());
      expect({ to, code: live.code, digest: sha256(live.stdout) }).toEqual({ to, code: 0, digest });
    }
  });
});

describe("malformed text input like capnp 1.6.1", () => {
  const cgr = (type: string) => join(goldenDir, type === "Person" ? "addressbook.cgr.bin" : "dynamic-kitchen.cgr.bin");
  const schemaPath = (type: string) =>
    join(repoRoot, "schema", type === "Person" ? "addressbook.capnp" : "dynamic-kitchen.capnp");
  const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

  // stdout, stderr and status from `capnp convert text:json`, with the `stack:` line of an
  // uncaught exception left out and the program name changed.
  const cases: [string, string, string, number, string, string][] = [
    ["empty-value-second", "Person", "(id = 1, name = \"a\")\n(id = 2, name = )", 1, "{\"id\": 1, \"name\": \"a\", \"employment\": {\"unemployed\": null}}\n{\"id\": 2, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 9-15: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["unterminated", "Person", "(id = 1, name = \"a\"", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:107: failed: Failed to read input."],
    ["bad-first-item", "Person", "(id = , name = \"b\")", 1, "{\"id\": 0, \"name\": \"b\", \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 1-5: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["empty-item", "Person", "(id = 1,, name = \"b\")", 1, "{\"id\": 1, \"name\": \"b\", \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 0-21: Parse error: Empty list item.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["operator-run", "Person", "(id =-1, name = \"c\")", 1, "{\"id\": 0, \"name\": \"c\", \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 6-7: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["two-values", "Person", "(id = 1 2, name = \"d\")", 1, "{\"id\": 0, \"name\": \"d\", \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 1-9: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["bad-list-element", "Person", "(name = \"x\", phones = [(number = \"1\"), (number = ), (number = \"3\")])", 1, "{ \"id\": 0,\n  \"name\": \"x\",\n  \"phones\": [{\"number\": \"1\", \"type\": \"mobile\"}, {\"type\": \"mobile\"}, {\"number\": \"3\", \"type\": \"mobile\"}],\n  \"employment\": {\"unemployed\": null} }\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 40-48: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["empty-list-element", "Person", "(phones = [ , (number = \"2\")])", 1, "{ \"id\": 0,\n  \"phones\": [{\"type\": \"mobile\"}, {\"number\": \"2\", \"type\": \"mobile\"}],\n  \"employment\": {\"unemployed\": null} }\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 10-29: Parse error: Empty list item.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["float-no-exponent", "KitchenSink", "(f64 = 1e, i8 = 3)", 1, "{ \"nothing\": null,\n  \"flag\": false,\n  \"flagDefaultTrue\": true,\n  \"i8\": 3,\n  \"i16\": -3000,\n  \"i32\": -100000,\n  \"i64\": \"-9007199254740993\",\n  \"u8\": 200,\n  \"u16\": 50000,\n  \"u32\": 3000000000,\n  \"u64\": \"9007199254740995\",\n  \"f32\": 1.5,\n  \"f64\": 0,\n  \"priority\": \"normal\",\n  \"meta\": {\"revision\": 1, \"nested\": {\"ok\": true, \"score\": 0.5}},\n  \"source\": {\"unset\": null},\n  \"none\": null }\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: expected endPtr == s.end() [e == ]; String does not contain valid floating number; s = 1e\nCode location: kj/string.c++:595\n*** END ERROR ***"],
    ["second-unterminated", "Person", "(id = 1)(id = 2", 1, "{\"id\": 1, \"employment\": {\"unemployed\": null}}\n", "*** Uncaught exception ***\ncapnp/serialize-text.c++:107: failed: Failed to read input."],
    ["extra-tokens", "Person", "(id = 1) junk", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:95: failed: expected parserInput.getPosition() == tokens.end() [(can't stringify) == (can't stringify)]; Extra tokens in input."],
    ["import", "Person", "(id = import \"x\")", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:69: failed: External constants not allowed."],
    ["embed", "Person", "(name = embed \"x\")", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:74: failed: External embeds not allowed."],
    ["constant", "Person", "(id = foo)", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:69: failed: External constants not allowed."],
    ["multiline", "Person", "(id = 1,\n  name = )", 1, "{\"id\": 1, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 3-9: Parse error.\nCode location: (capnp text input):2\n*** END ERROR ***"],
    ["octal-nine", "Person", "(id = 09)", 1, "{\"id\": 0, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 1-8: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["nested-bad", "Person", "(employment = (employer = ), id = 6)", 1, "{\"id\": 6, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 15-25: Parse error.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["leading-comma", "Person", "(, id = 5)", 1, "{\"id\": 5, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: 0-10: Parse error: Empty list item.\nCode location: (capnp text input):1\n*** END ERROR ***"],
    ["bad-escape", "Person", "(name = \"a\\q\")", 1, "", "*** Uncaught exception ***\ncapnp/serialize-text.c++:107: failed: Failed to read input."],
    ["not-a-struct", "Person", "(5)", 1, "{\"id\": 0, \"employment\": {\"unemployed\": null}}\n", "*** ERROR CONVERTING PREVIOUS MESSAGE ***\nThe following error occurred while converting the message above.\nThis probably means the input data is invalid/corrupted.\nException description: expected expression.isTuple(); Input does not contain a struct.\nCode location: capnp/serialize-text.c++:134\n*** END ERROR ***"],
  ];

  for (const [name, type, input, code, stdout, stderr] of cases) {
    test(`${name} converts as capnp does`, async () => {
      const r = await execCliInMemory(["convert", "text:json", cgr(type), type], latin1(input));
      expect({ code: r.code, stdout: Buffer.from(r.stdout).toString("latin1"), stderr: r.stderr }).toEqual({
        code,
        stdout,
        stderr,
      });
    });
  }

  test.skipIf(!hasCapnp)("expectations match live capnp", () => {
    for (const [name, type, input, code, stdout, stderr] of cases) {
      const live = execCapnp(["convert", "text:json", schemaPath(type), type], latin1(input));
      const liveErr = live.stderr
        .replace(/^stack: .*\n/m, "")
        .replace(/capnp convert/g, "capnp-ts convert")
        .replace(/\n$/, "");
      expect({ name, code: live.code, stdout: Buffer.from(live.stdout).toString("latin1"), stderr: liveErr }).toEqual({
        name,
        code,
        stdout,
        stderr,
      });
    }
  });
});

describe("JSON array size limit like capnp 1.6.1", () => {
  const ksCgr = join(goldenDir, "dynamic-kitchen.cgr.bin");

  async function amplifiedVoids(count: number): Promise<Uint8Array> {
    const enc = await execCliInMemory(
      ["encode", ksCgr, "KitchenSink"],
      new TextEncoder().encode("(voids = [void])"),
    );
    expect(enc.code).toBe(0);
    const msg = enc.stdout.slice();
    const view = new DataView(msg.buffer);
    let patched = 0;
    for (let at = 8; at + 8 <= msg.byteLength; at += 8) {
      if ((view.getUint32(at, true) & 3) === 1 && view.getUint32(at + 4, true) === 1 << 3) {
        view.setUint32(at + 4, count << 3, true);
        patched++;
      }
    }
    expect(patched).toBe(1);
    return msg;
  }

  for (const [count, message] of [
    [178956971, "total size of struct list is larger than max segment size"],
    [178956970, "requested object size exceeds maximum segment size"],
    [348127232, "total size of struct list is larger than max segment size"],
  ] as [number, string][]) {
    test(`List(Void) of ${count} elements fails before building the array`, async () => {
      const r = await execCliInMemory(
        ["convert", "binary:json", ksCgr, "KitchenSink"],
        await amplifiedVoids(count),
      );
      expect(r.code).toBe(1);
      expect(r.stdout.byteLength).toBe(0);
      expect(r.stderr).toBe(`capnp-ts: ${message}`);
    });
  }
});

describe("eval of an unset struct field", () => {
  const unionCgr = join(goldenDir, "eval-unions.cgr.bin");
  const expected: [string, number[]][] = [
    ["binary", [0, 0, 0, 0, 1, 0, 0, 0, 0xfc, 0xff, 0xff, 0xff, 0, 0, 0, 0]],
    ["flat", [0xfc, 0xff, 0xff, 0xff, 0, 0, 0, 0]],
    ["packed", [0x10, 0x01, 0x0f, 0xfc, 0xff, 0xff, 0xff]],
    ["canonical", [0xfc, 0xff, 0xff, 0xff, 0, 0, 0, 0]],
    ["flat-packed", [0x0f, 0xfc, 0xff, 0xff, 0xff]],
  ];
  for (const [format, bytes] of expected) {
    test(`-o${format} writes a zero-sized root struct like capnp 1.6.1`, async () => {
      const ours = await execCliInMemory(["eval", `-o${format}`, unionCgr, "customEmpty.flatTag"]);
      expect(ours.code).toBe(0);
      expect([...ours.stdout]).toEqual(bytes);
    });
  }
});

describe("capnp-ts.mjs launcher without dist", () => {
  test("prints a one-line hint to run bun run build without a stack trace", () => {
    const dir = mkdtempSync(join(tmpdir(), "capnp-ts-nodist-"));
    try {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const copiedBin = join(binDir, "capnp-ts.mjs");
      writeFileSync(copiedBin, readFileSync(cliBin));
      const res = spawnSync(process.execPath, [copiedBin, "--version"], {
        encoding: "utf8",
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      const lines = res.stderr.trimEnd().split("\n");
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("bun run build");
      expect(res.stderr).not.toContain("at ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("capnp-ts CLI with an empty CodeGeneratorRequest", () => {
  test("a null-root request loads and the name lookup reports the missing name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capnp-ts-empty-cgr-"));
    try {
      const cgr = join(dir, "empty.cgr.bin");
      const nullRoot = new Uint8Array(16);
      nullRoot[4] = 1;
      writeFileSync(cgr, nullRoot);
      const evaluated = await execCliInMemory(["eval", cgr, "foo"]);
      expect(evaluated.code).toBe(1);
      expect(evaluated.stderr).toContain("'foo' is not defined.");
      for (const argv of [
        ["decode", cgr, "Foo"],
        ["encode", cgr, "Foo"],
        ["convert", "binary:text", cgr, "Foo"],
      ]) {
        const run = await execCliInMemory(argv);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("'Foo' is not defined");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("root type names that use aliases like capnp 1.6.1", () => {
  // capnp 1.6.1 `convert text:text cli-alias.capnp <type>` echoes each input.
  const schema = join(here, "cli-alias.capnp");
  test.skipIf(!hasCapnp).each([
    ["BoxText", '(value = "a")'],
    ["BoxText.Inner", '(label = "b")'],
    ["BoxList", "(value = [1, 2])"],
    ["DeepRoot", "(n = 5)"],
    ["Holder.DeepAlias", "(n = 6)"],
    ["Holder.Inner", '(label = "c")'],
    ["Chain", '(value = "d")'],
    ["Box(BoxText)", '(value = (value = "e"))'],
    ["Box(Text).Self", '(value = "f")'],
    ["BoxText.Self", '(value = "g")'],
    ["BoxList.Self", "(value = [3, 4])"],
    ["Box.Self", "()"],
    ["Box(BoxText.Self).Self", '(value = (value = "h"))'],
  ])("%s", async (type, text) => {
    const ts = await execCliInMemory(
      ["convert", "text:text", schema, type],
      new TextEncoder().encode(text),
    );
    expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr]).toEqual([
      0,
      `${text}\n`,
      "",
    ]);
  });

  // capnp 1.6.1 `encode cli-alias-generic.capnp <type>` on the same text.
  // An alias inside a generic struct keeps the arguments of every enclosing
  // scope, also when it names another alias or a type in an outer scope.
  const generic = join(here, "cli-alias-generic.capnp");
  test.skipIf(!hasCapnp).each([
    ["Box(Text).IntNested", "(first = \"x\", second = \"y\")",
      "000000000500000000000000000002000500000012000000050000001200000078000000000000007900000000000000"],
    ["Box(Text).IntNested2", "(first = \"x\", second = \"y\")",
      "000000000500000000000000000002000500000012000000050000001200000078000000000000007900000000000000"],
    ["TextBox.IntNested", "(first = \"x\", second = \"y\")",
      "000000000500000000000000000002000500000012000000050000001200000078000000000000007900000000000000"],
    ["TextBoxNested", "(first = \"x\", second = \"y\")",
      "000000000500000000000000000002000500000012000000050000001200000078000000000000007900000000000000"],
    ["Box(Text).Nested(Data).Pair", "(first = \"x\", second = 0x\"01\")",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000100000000000000"],
    ["Box(Data).Nested(Text).Flip", "(first = 0x\"01\", second = 0x\"02\")",
      "00000000050000000000000000000200050000000a000000050000000a00000001000000000000000200000000000000"],
    ["Box(Data).Nested(Text).Flip.Pair.Flip", "(first = 0x\"01\", second = 0x\"02\")",
      "00000000050000000000000000000200050000000a000000050000000a00000001000000000000000200000000000000"],
    ["BoxNested2", "(first = \"x\")",
      "00000000040000000000000000000200050000001200000000000000000000007800000000000000"],
    ["Outer(Text).Mid.InnerData", "(p = \"x\", q = 0x\"01\")",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000100000000000000"],
    ["Outer(Text).Mid.InnerLeaf", "(p = \"x\", q = 0x\"01\")",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000100000000000000"],
    ["Outer(Text).Deep", "(p = \"x\", q = 0x\"01\")",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000100000000000000"],
    ["OuterText.Deep", "(p = \"x\", q = 0x\"01\")",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000100000000000000"],
    ["OuterText.Mid.Inner(List(UInt8)).L", "(p = \"x\", q = [3])",
      "000000000500000000000000000002000500000012000000050000000a00000078000000000000000300000000000000"],
    ["Outer(Data).Mid.Inner(List(Text)).Up.L", "(p = 0x\"01\", q = \"y\")",
      "00000000050000000000000000000200050000000a000000050000001200000001000000000000007900000000000000"],
    ["Outer.Mid.InnerData.L", "(q = 0x\"01\")",
      "000000000400000000000000000002000000000000000000010000000a0000000100000000000000"],
    ["G1(Text).G2(Data).G3(List(UInt8)).Self3", "(p = \"x\", q = 0x\"01\", r = [3])",
      "000000000700000000000000000003000900000012000000090000000a000000090000000a000000780000000000000001000000000000000300000000000000"],
    ["G1(Text).G2(Data).G3(List(UInt8)).Sib", "(p = \"x\", q = 0x\"01\", r = \"y\")",
      "000000000700000000000000000003000900000012000000090000000a0000000900000012000000780000000000000001000000000000007900000000000000"],
    ["G1(Text).G2(Data).Three", "(p = \"x\", q = 0x\"01\", r = 0x\"02\")",
      "000000000700000000000000000003000900000012000000090000000a000000090000000a000000780000000000000001000000000000000200000000000000"],
    ["G1(Text).TwoThree", "(p = \"x\", q = \"y\", r = \"z\")",
      "00000000070000000000000000000300090000001200000009000000120000000900000012000000780000000000000079000000000000007a00000000000000"],
    ["G1(Text).TwoThree.Sib", "(p = \"x\", q = \"y\", r = \"z\")",
      "00000000070000000000000000000300090000001200000009000000120000000900000012000000780000000000000079000000000000007a00000000000000"],
    ["G1(Data).Two.Three.Self3.Sib", "(p = 0x\"01\", q = 0x\"02\", r = 0x\"03\")",
      "00000000070000000000000000000300090000000a000000090000000a000000090000000a000000010000000000000002000000000000000300000000000000"],
    ["Shadow(Text).N(Data).Up", "(o = \"x\")",
      "0000000003000000000000000000010001000000120000007800000000000000"],
    ["Shadow(Text).M", "(o = \"x\")",
      "0000000003000000000000000000010001000000120000007800000000000000"],
    ["Holder(Text).WrapItem", "(u = (x = \"hi\"))",
      "000000000400000000000000000001000000000000000100010000001a0000006869000000000000"],
    ["Holder(Text).WrapListItem", "(u = [(x = \"hi\")])",
      "00000000050000000000000000000100010000000f0000000400000000000100010000001a0000006869000000000000"],
    ["Holder(Text).WrapItemAlias", "(u = (x = \"hi\"))",
      "000000000400000000000000000001000000000000000100010000001a0000006869000000000000"],
    ["TextHolder.WrapItem", "(u = (x = \"hi\"))",
      "000000000400000000000000000001000000000000000100010000001a0000006869000000000000"],
    ["Holder(Text).Sub(Data).WrapOuterItem", "(u = (x = \"hi\"))",
      "000000000400000000000000000001000000000000000100010000001a0000006869000000000000"],
    ["Holder(Text).Sub(Data).WrapListOuterItem", "(u = [(x = \"hi\")])",
      "00000000050000000000000000000100010000000f0000000400000000000100010000001a0000006869000000000000"],
  ])("%s keeps the arguments of its scopes", async (type, text, hex) => {
    const ts = await execCliInMemory(["encode", generic, type], new TextEncoder().encode(text));
    expect([ts.code, Buffer.from(ts.stdout).toString("hex"), ts.stderr]).toEqual([0, hex, ""]);
  });

  test.skipIf(!hasCapnp)("a name that is not declared is still an error", async () => {
    const ts = await execCliInMemory(
      ["convert", "text:text", schema, "Missing"],
      new TextEncoder().encode("()"),
    );
    expect(ts.code).toBe(1);
    expect(ts.stderr).toContain("Missing: 1-7: Not defined: Missing");
  });
});

describe("schema loading like capnp 1.6.1", () => {
  // Expected output is what capnp 1.6.1 prints for the same files.
  const capnpInclude = (() => {
    const which = spawnSync("which", ["capnp"], { encoding: "utf-8" });
    if (which.status !== 0) return null;
    const dir = join(dirname(which.stdout.trim()), "..", "include");
    return existsSync(join(dir, "capnp", "c++.capnp")) ? dir : null;
  })();

  function withTree(files: Record<string, string>, run: (root: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "capnp-ts-schema-load-"));
    return (async () => {
      try {
        for (const [name, body] of Object.entries(files)) {
          mkdirSync(dirname(join(root, name)), { recursive: true });
          writeFileSync(join(root, name), body);
        }
        await run(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    })();
  }

  const noId = {
    "plain.capnp": 'const foo :Text = "bar";\n',
    "sub/x.capnp": "@0xd1e2f3a4b5c6d7e8;\nstruct X { a @0 :UInt8 = 3; t @1 :Text; }\n",
    "sub/blob.txt": "abc",
    "top.capnp":
      '# "import" in a comment\nusing X = import "sub/x.capnp".X;\n' +
      'const s :Text = "import \\"q\\"";\nconst b :Data = embed "sub/blob.txt";\n' +
      "const foo :X = (a = 9, t = .s);\n",
  };

  test.skipIf(!hasCapnp).each([
    ["plain.capnp", "foo", '"bar"\n'],
    ["top.capnp", "foo", '(a = 9, t = "import \\"q\\"")\n'],
    ["top.capnp", "b", '"abc"\n'],
  ])("eval reads %s %s without a file ID", (file, name, expected) =>
    withTree(noId, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, file), name]);
      expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr]).toEqual([
        0,
        expected,
        "",
      ]);
    }));

  const lazy = {
    "sub/x.capnp": "@0xd1e2f3a4b5c6d7e3;\nstruct X { a @0 :UInt8 = 3; }\n",
    "lazy.capnp":
      '@0xd1e2f3a4b5c6d7e2;\nconst foo :Text = "a";\nconst bad :Int8 = 300;\n' +
      "struct S { x @0 :Missing; }\nconst ok :UInt8 = 3;\n",
    "noid.capnp":
      '# no id\nusing X = import "sub/x.capnp".X;\nconst foo :X = (a = 9);\n' +
      'struct Bad { b @0 :Nope; inner @1 :Group; struct Group { c @0 :Text = "x;}"; } }\n' +
      "const list :List(UInt8) = [1, 2,\n  3];\nconst uses :UInt8 = .bad2;\n" +
      "const bad2 :UInt8 = 1000;\nenum E { a @0; b @1; }\nconst e :E = c;\n",
    "dep.capnp":
      '@0xd1e2f3a4b5c6d7e4;\nconst foo :Text = "a";\nconst p :Bad = ();\n' +
      "struct Bad { x @0 :Missing; }\nannotation ann(struct) :Missing2;\nconst q :UInt8 = 4;\n",
  };

  test.skipIf(!hasCapnp).each([
    ["lazy.capnp", "foo", '"a"\n'],
    ["lazy.capnp", "ok", "3\n"],
    ["noid.capnp", "foo", "(a = 9)\n"],
    ["noid.capnp", "list", "[1, 2, 3]\n"],
    ["dep.capnp", "foo", '"a"\n'],
    ["dep.capnp", "q", "4\n"],
  ])("eval of %s %s ignores errors in declarations it does not use", (file, name, expected) =>
    withTree(lazy, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, file), name]);
      expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr]).toEqual([
        0,
        expected,
        "",
      ]);
    }));

  test.skipIf(!hasCapnp)("eval still reports an error in the declaration it evaluates", () =>
    withTree(lazy, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, "lazy.capnp"), "bad"]);
      expect(ts.code).toBe(1);
      expect(ts.stderr).toContain("lazy.capnp:3:19-22: error: Integer value out of range.");
    }));

  // Expected output is what capnp 1.6.1 writes for the same files and input.
  const convertTree = {
    "noid.capnp": "struct T { a @0 :UInt8; }\n",
    "both.capnp": "struct T { a @0 :UInt8; }\nconst bad :Int8 = 300;\n",
    "lazy.capnp": "@0xd1e2f3a4b5c6d7e4;\nstruct T { a @0 :UInt8; }\nconst bad :Int8 = 300;\n",
  };
  const textInput = new TextEncoder().encode("(a = 5)");
  const binaryIn = Uint8Array.from(Buffer.from("000000000200000000000000010000000500000000000000", "hex"));
  const convertCases: [string, string[], Uint8Array, string][] = [
    ["convert text:json", ["convert", "text:json"], textInput, '{"a": 5}\n'],
    ["convert text:packed", ["convert", "text:packed"], textInput, "100210010105"],
    ["encode", ["encode"], textInput, "000000000200000000000000010000000500000000000000"],
    ["encode -p", ["encode", "-p"], textInput, "100210010105"],
    ["decode", ["decode"], binaryIn, "(a = 5)\n"],
  ];
  const shown = (argv: string[], out: Uint8Array) =>
    argv[0] === "encode" || argv[1] === "text:packed"
      ? Buffer.from(out).toString("hex")
      : new TextDecoder().decode(out);

  test.skipIf(!hasCapnp).each(convertCases)(
    "%s reports a file without an ID, converts, and exits 1",
    (_name, argv, input, expected) =>
      withTree(convertTree, async (root) => {
        for (const file of ["noid.capnp", "both.capnp"]) {
          const path = join(root, file);
          const ts = await execCliInMemory([...argv, path, "T"], input);
          expect([ts.code, shown(argv, ts.stdout)]).toEqual([1, expected]);
          expect(ts.stderr).toMatch(
            new RegExp(
              `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:1:1: error: File does not declare an ID\\.  I've generated one for you\\.  Add this line to your file: @0x[0-9a-f]{16};$`,
            ),
          );
        }
      }),
  );

  test.skipIf(!hasCapnp).each(convertCases)(
    "%s ignores errors in declarations the root type does not use",
    (_name, argv, input, expected) =>
      withTree(convertTree, async (root) => {
        const ts = await execCliInMemory([...argv, join(root, "lazy.capnp"), "T"], input);
        expect([ts.code, shown(argv, ts.stdout), ts.stderr]).toEqual([0, expected, ""]);
      }),
  );

  test.skipIf(!hasCapnp)("convert still reports a root type that is not defined", () =>
    withTree(convertTree, async (root) => {
      const ts = await execCliInMemory(["encode", join(root, "noid.capnp"), "Nope"], textInput);
      expect(ts.code).toBe(1);
      expect(ts.stdout.byteLength).toBe(0);
      expect(ts.stderr).toContain("File does not declare an ID.");
      expect(ts.stderr).toContain("Nope: 1-4: Not defined: Nope");
    }));

  // Expected output is what capnp 1.6.1 writes for `decode <file> T` and `eval <file> k`.
  const eagerHead = "@0xd1e2f3a4b5c6d7e5;\nstruct T { a @0 :UInt8; }\nconst k :UInt8 = 7;\n";
  const eagerTree = {
    "syntax.capnp": `${eagerHead}struct Bad { b @0 :UInt32 }\n`,
    "lower.capnp": `${eagerHead}struct bad { b @0 :UInt32; }\n`,
    "badid.capnp": `${eagerHead}struct Bad @0x1 { b @0 :UInt32; }\n`,
    "dup.capnp": `${eagerHead}struct Two {}\nstruct Two {}\n`,
    "alias.capnp": `${eagerHead}struct S { grp :group { g @0 :UInt32; } }\nusing GrpA = S.grp;\n`,
    "nested.capnp": `${eagerHead}struct Bad { B @0 :UInt32; struct in {} struct in {} }\n`,
  };
  const eagerCases: [string, string[]][] = [
    ["lower.capnp", ["4:8-11: error: Type names must begin with a capital letter."]],
    ["badid.capnp", ["4:13-16: error: Invalid ID.  Please generate a new one with 'capnpc -i'."]],
    [
      "dup.capnp",
      [
        "5:8-11: error: Duplicate ID @0xad7e476e21d4260b.",
        "4:8-11: error: ID @0xad7e476e21d4260b originally used here.",
        "5:8-11: error: 'Two' is already defined in this scope.",
        "4:8-11: error: 'Two' previously defined here.",
      ],
    ],
    ["alias.capnp", ["5:7-11: error: Non-type names must begin with a lower-case letter."]],
    ["nested.capnp", []],
  ];
  const eagerRuns: [string, string[], Uint8Array, string][] = [
    ["decode", ["decode"], binaryIn, "(a = 5)\n"],
    ["eval", ["eval"], new Uint8Array(), "7\n"],
  ];

  test.skipIf(!hasCapnp).each(
    eagerCases.flatMap(([file, errors]) => eagerRuns.map((run) => [run[0], file, errors, run] as const)),
  )("%s %s reports the errors capnp finds in the whole file and still runs", (_cmd, file, errors, run) =>
    withTree(eagerTree, async (root) => {
      const path = join(root, file);
      const [, argv, input, expected] = run;
      const ts = await execCliInMemory([...argv, path, argv[0] === "eval" ? "k" : "T"], input);
      const stderr = errors.map((e) => `${path}:${e}`).join("\n");
      expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr.trimEnd()]).toEqual([
        errors.length > 0 ? 1 : 0,
        expected,
        stderr,
      ]);
    }));

  test.skipIf(!hasCapnp).each(eagerRuns)("%s stops after a parse error", (_cmd, argv, input) =>
    withTree(eagerTree, async (root) => {
      const path = join(root, "syntax.capnp");
      const ts = await execCliInMemory([...argv, path, argv[0] === "eval" ? "k" : "T"], input);
      expect(ts.code).toBe(1);
      expect(ts.stdout.byteLength).toBe(0);
      expect(ts.stderr).toContain(`${path}:4:27: error: Parse error.`);
    }));

  test.skipIf(!hasCapnp || capnpInclude === null).each([
    ["text:binary", "000000000200000000000000010000000700000000000000"],
    ["text:json", '{"a": 7}\n'],
    ["text:text", "(a = 7)\n"],
  ])("convert %s reads a tree that ships its own capnp/c++.capnp", (format, expected) =>
    withTree(
      {
        "capnp/c++.capnp": readFileSync(join(capnpInclude!, "capnp", "c++.capnp"), "utf-8"),
        "capnp/t.capnp":
          '@0xc1e2f3a4b5c6d7e1;\nusing Cxx = import "c++.capnp";\n$Cxx.namespace("t");\n' +
          "interface S { m @0 () -> stream; }\nstruct T { a @0 :UInt8; }\n",
      },
      async (root) => {
        const ts = await execCliInMemory(
          ["convert", format!, join(root, "capnp", "t.capnp"), "T"],
          new TextEncoder().encode("(a = 7)"),
        );
        const out =
          format === "text:binary"
            ? Buffer.from(ts.stdout).toString("hex")
            : new TextDecoder().decode(ts.stdout);
        expect([ts.code, out, ts.stderr]).toEqual([0, expected, ""]);
      },
    ));

  // `capnp compile` reports the missing ID of an imported file only once the
  // file importing it has one. Expected output is what capnp 1.6.1 writes.
  const noIdImports = {
    "chain/a.capnp": 'using B = import "b.capnp";\nconst av :UInt32 = B.bv;\n',
    "chain/b.capnp": 'using C = import "c.capnp";\nconst bv :UInt32 = C.cv;\n',
    "chain/c.capnp": "const cv :UInt32 = 777;\n",
    "cyc/a.capnp": 'using B = import "b.capnp";\nconst x :UInt32 = 5;\nconst av :UInt32 = B.bv;\n',
    "cyc/b.capnp": 'using A = import "a.capnp";\nconst bv :UInt32 = A.x;\n',
    "cyc3/a.capnp": 'using B = import "b.capnp";\nconst av :UInt32 = B.bv;\nconst ax :UInt32 = 1;\n',
    "cyc3/b.capnp": 'using C = import "c.capnp";\nconst bv :UInt32 = C.cv;\n',
    "cyc3/c.capnp": 'using A = import "a.capnp";\nconst cv :UInt32 = A.ax;\n',
    "self/s.capnp": 'using S = import "s.capnp";\nconst x :UInt32 = 3;\nconst y :UInt32 = S.x;\n',
    "deep/a.capnp": 'using B = import "b.capnp";\nconst av :UInt32 = B.bv;\nstruct Bad { x @0 :Nope; }\n',
    "deep/b.capnp": 'using C = import "c.capnp";\nconst bv :UInt32 = C.cv;\n',
    "deep/c.capnp": 'using D = import "d.capnp";\nconst cv :UInt32 = D.dv;\n',
    "deep/d.capnp": "const dv :UInt32 = 9;\n",
    "struct/a.capnp": 'using B = import "b.capnp";\nstruct S { b @0 :B.T; }\nconst s :S = (b = (v = 3));\n',
    "struct/b.capnp": "struct T { v @0 :UInt32; }\n",
    "err/imported/a.capnp": 'using B = import "b.capnp"; const av :UInt32 = B.bv;\n',
    "err/imported/b.capnp": "const bv :UInt32 = 300000000000;\n",
    "err/mixed/a.capnp": 'using B = import "b.capnp";\nconst av :UInt32 = B.bv;\nstruct Unused { x @0 :Nope; }\n',
    "err/mixed/b.capnp": "const bv :UInt32 = .missing;\n",
    "err/cyc/a.capnp": 'using B = import "b.capnp";\nconst x :UInt32 = 5;\nconst av :UInt32 = B.bv;\n',
    "err/cyc/b.capnp": 'using A = import "a.capnp";\nconst bv :UInt32 = A.nope;\n',
    "err/self/s.capnp": 'using S = import "s.capnp";\nconst y :UInt32 = S.nope;\nconst z :UInt32 = 1;\n',
  };

  test.skipIf(!hasCapnp).each([
    ["chain/a.capnp", "av", "777\n"],
    ["cyc/a.capnp", "av", "5\n"],
    ["cyc/b.capnp", "bv", "5\n"],
    ["cyc3/a.capnp", "av", "1\n"],
    ["self/s.capnp", "y", "3\n"],
    ["deep/a.capnp", "av", "9\n"],
    ["struct/a.capnp", "s", "(b = (v = 3))\n"],
  ])("eval of %s %s reads imports without a file ID", (file, name, expected) =>
    withTree(noIdImports, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, file), name]);
      expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr]).toEqual([0, expected, ""]);
    }));

  // capnp 1.6.1 also prints the value it recovers to on stdout; see parity.org.
  test.skipIf(!hasCapnp).each([
    ["err/imported/a.capnp", "av", "err/imported/b.capnp:1:20-32: error: Integer value out of range."],
    ["err/mixed/a.capnp", "av", "err/mixed/b.capnp:1:21-28: error: Not defined: missing"],
    ["err/cyc/a.capnp", "av", "err/cyc/b.capnp:2:22-26: error: 'A' has no member named 'nope'"],
    ["err/self/s.capnp", "y", "err/self/s.capnp:2:21-25: error: 'S' has no member named 'nope'"],
  ])("eval of %s %s reports the error in the file without an ID that it uses", (file, name, error) =>
    withTree(noIdImports, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, file), name]);
      expect([ts.code, ts.stderr.replace(/^capnp-ts: /, "").trimEnd()]).toEqual([1, join(root, error)]);
    }));

  test.skipIf(!hasCapnp)("encode reads imports without a file ID and reports only the top file", () =>
    withTree(noIdImports, async (root) => {
      const path = join(root, "struct/a.capnp");
      const ts = await execCliInMemory(["encode", path, "S"], new TextEncoder().encode("(b = (v = 1))"));
      expect([ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
        1,
        "0000000003000000000000000000010000000000010000000100000000000000",
      ]);
      expect(ts.stderr).toMatch(
        new RegExp(
          `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:1:1: error: File does not declare an ID\\.  I've generated one for you\\.  Add this line to your file: @0x[0-9a-f]{16};$`,
        ),
      );
    }));

  const shippedNoId = () => ({
    "ship/capnp/c++.capnp": readFileSync(join(capnpInclude!, "capnp", "c++.capnp"), "utf-8"),
    "ship/app.capnp":
      'using Cxx = import "/capnp/c++.capnp";\nusing CxxRel = import "capnp/c++.capnp";\n' +
      'using D = import "dep.capnp";\n$Cxx.namespace("demo");\nstruct Msg { n @0 :UInt32; }\n' +
      "const m :Msg = (n = D.dv);\nstruct UnusedBad { bad @0 :NoSuch; }\n",
    "ship/dep.capnp": "const dv :UInt32 = 42;\n",
  });

  test.skipIf(!hasCapnp || capnpInclude === null)(
    "eval reads a tree that ships capnp/c++.capnp with files without an ID and unused errors",
    () =>
      withTree(shippedNoId(), async (root) => {
        const ts = await execCliInMemory(["eval", join(root, "ship/app.capnp"), "m"]);
        expect([ts.code, new TextDecoder().decode(ts.stdout), ts.stderr]).toEqual([0, "(n = 42)\n", ""]);
      }),
  );

  test.skipIf(!hasCapnp || capnpInclude === null)(
    "encode reads a tree that ships capnp/c++.capnp with files without an ID and unused errors",
    () =>
      withTree(shippedNoId(), async (root) => {
        const path = join(root, "ship/app.capnp");
        const ts = await execCliInMemory(["encode", path, "Msg"], new TextEncoder().encode("(n = 1)"));
        expect([ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
          1,
          "000000000200000000000000010000000100000000000000",
        ]);
        expect(ts.stderr).toMatch(
          new RegExp(
            `^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:1:1: error: File does not declare an ID\\.  I've generated one for you\\.  Add this line to your file: @0x[0-9a-f]{16};$`,
          ),
        );
      }),
  );

  test.skipIf(process.platform === "win32")(
    "eval stops retrying when every compile reports another file without an ID",
    async () => {
      // A stand-in `capnp` that never succeeds and names a new file each time.
      const root = mkdtempSync(join(tmpdir(), "capnp-ts-noid-bound-"));
      const path = process.env.PATH;
      try {
        mkdirSync(join(root, "bin"));
        writeFileSync(
          join(root, "bin", "capnp"),
          '#!/bin/sh\nd=$(dirname "$0")\nn=$(($(cat "$d/count" 2>/dev/null || echo 0) + 1))\n' +
            'echo $n > "$d/count"\n: > "$d/f$n.capnp"\n' +
            "echo \"$d/f$n.capnp:1:1: error: File does not declare an ID.  I've generated one for you.  " +
            'Add this line to your file: @0x8000000000000001;" >&2\nexit 1\n',
          { mode: 0o755 },
        );
        writeFileSync(join(root, "top.capnp"), "const k :UInt8 = 1;\n");
        process.env.PATH = `${join(root, "bin")}:${path}`;
        const ts = await execCliInMemory(["eval", join(root, "top.capnp"), "k"]);
        expect(ts.code).toBe(1);
        expect(ts.stderr).toContain("File does not declare an ID.");
        // 1 compile, then at most 1 round per file of the import closure and
        // per top-level declaration, and 2 more.
        expect(Number(readFileSync(join(root, "bin", "count"), "utf-8"))).toBeLessThanOrEqual(5);
      } finally {
        process.env.PATH = path;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("eval output flags like capnp 1.6.1", () => {
  // capnp 1.6.1 `eval <flags> evalflags.capnp foo`: -b, -p and --flat win over -o.
  const packed = "1004500101010c11012207626172";
  test.skipIf(!hasCapnp).each([
    [["-p", "-obinary"], packed],
    [["-obinary", "-p"], packed],
    [["-p"], packed],
    [["-p", "-ojson"], packed],
    [["-ocanonical", "-p"], packed],
    [["-b", "-ojson"], "000000000400000000000000010001000c0000000000000001000000220000006261720000000000"],
    [["--flat", "-otext"], "00000000010001000c0000000000000001000000220000006261720000000000"],
    [["--flat", "-p", "-obinary"], "500101010c11012207626172"],
  ])("eval %p", async (flags, expected) => {
    const root = mkdtempSync(join(tmpdir(), "capnp-ts-eval-flags-"));
    try {
      const file = join(root, "evalflags.capnp");
      writeFileSync(
        file,
        '@0xd1e2f3a4b5c6d7f2;\nstruct Thing { a @0 :UInt16; b @1 :Text; }\nconst foo :Thing = (a = 12, b = "bar");\n',
      );
      const ts = await execCliInMemory(["eval", ...flags, file, "foo"]);
      expect([ts.code, Buffer.from(ts.stdout).toString("hex"), ts.stderr]).toEqual([0, expected, ""]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("root types and imports like capnp 1.6.1", () => {
  // Expected output is what capnp 1.6.1 prints for the same files.
  const capnpInclude = (() => {
    const which = spawnSync("which", ["capnp"], { encoding: "utf-8" });
    if (which.status !== 0) return null;
    const dir = join(dirname(which.stdout.trim()), "..", "include");
    return existsSync(join(dir, "capnp", "schema.capnp")) ? dir : null;
  })();

  async function inTree(files: Record<string, string>, run: (root: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "capnp-ts-root-types-"));
    try {
      for (const [name, body] of Object.entries(files)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), body);
      }
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const enc = (text: string) => new TextEncoder().encode(text);
  const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

  const imports = {
    "b.capnp":
      "@0xd1e2f3a4b5c6d7f1;\nstruct Foo { a @0 :UInt32; using FooAlias = Foo; }\n" +
      "struct G3(A, B) { struct Y { y @0 :UInt16; } }\n" +
      "struct Outer(T) { struct Inner(U) { u @0 :U; } }\n",
    "a.capnp":
      '@0xd1e2f3a4b5c6d7f2;\nusing Imp = import "b.capnp";\nusing ImpFoo = import "b.capnp".Foo;\n' +
      "using G3 = Imp.G3;\nstruct TopShadow { a @0 :UInt32; }\n" +
      "struct S {\n  struct TopShadow { b @0 :Text; }\n  using GlobalHit = .TopShadow;\n}\n",
  };

  test.skipIf(!hasCapnp).each(["Imp.Foo", "ImpFoo", "Imp.Foo.FooAlias", 'import "b.capnp".Foo', "S.GlobalHit"])(
    "the root type %s",
    (name) =>
      inTree(imports, async (root) => {
        const ts = await execCliInMemory(["convert", "text:text", join(root, "a.capnp"), name], enc("(a = 7)"));
        expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "(a = 7)\n", ""]);
      }),
  );

  test.skipIf(!hasCapnp).each([
    ["G3(Text,Text,Text).Y", "1-18: Too many generic parameters."],
    ["Imp.Outer(Text).Inner(UInt8)", "23-27: Sorry, only pointer types can be used as generic parameters."],
  ])("the root type %s is an error", (name, error) =>
    inTree(imports, async (root) => {
      const ts = await execCliInMemory(["encode", join(root, "a.capnp"), name], enc("()"));
      expect(ts.code).toBe(1);
      expect(ts.stderr).toContain(`${name}: ${error}`);
    }),
  );

  test.skipIf(!hasCapnp || capnpInclude === null)(
    "a root that reaches a shipped and the installed schema.capnp reports the duplicate ID",
    () =>
      inTree(
        {
          "capnp/schema.capnp": readFileSync(join(capnpInclude!, "capnp", "schema.capnp"), "utf-8"),
          "capnp/types.capnp":
            '@0xd1e2f3a4b5c6d7f3;\nusing S1 = import "schema.capnp";\nusing S2 = import "/capnp/schema.capnp";\n' +
            "struct Root { a @0 :UInt32; n @1 :S1.Node; m @2 :S2.Node; }\n" +
            "struct Root2 { a @0 :UInt32; n @1 :S1.Node; }\n",
        },
        async (root) => {
          const schema = join(root, "capnp", "types.capnp");
          const both = await execCliInMemory(["convert", "text:text", schema, "Root"], enc("(a = 5)"));
          expect([both.code, dec(both.stdout)]).toEqual([1, "(a = 5)\n"]);
          expect(both.stderr).toContain("schema.capnp:1:1: error: Duplicate ID @0xa93fc509624c72d9.");
          const one = await execCliInMemory(["convert", "text:text", schema, "Root2"], enc("(a = 5)"));
          expect([one.code, dec(one.stdout), one.stderr]).toEqual([0, "(a = 5)\n", ""]);
        },
      ),
  );

  test.skipIf(!hasCapnp || capnpInclude === null)(
    "JSON skips the annotations of the second copy of json.capnp",
    () =>
      inTree(
        {
          "capnp/c++.capnp": readFileSync(join(capnpInclude!, "capnp", "c++.capnp"), "utf-8"),
          "capnp/compat/json.capnp": readFileSync(join(capnpInclude!, "capnp", "compat", "json.capnp"), "utf-8"),
          "capnp/annot.capnp":
            '@0xd1e2f3a4b5c6d7f4;\nusing Json = import "compat/json.capnp";\n' +
            'using Json2 = import "/capnp/compat/json.capnp";\n' +
            'struct Root { a @0 :UInt32 $Json.name("aa"); b @1 :Text $Json2.name("bb"); }\n',
        },
        async (root) => {
          const schema = join(root, "capnp", "annot.capnp");
          const json = await execCliInMemory(["convert", "json:text", schema, "Root"], enc('{"aa": 5, "bb": "x"}'));
          expect([json.code, dec(json.stdout)]).toEqual([1, "(a = 5)\n"]);
          expect(json.stderr).toContain("json.capnp:1:1: error: Duplicate ID @0x8ef99297a43a5e34.");
          const text = await execCliInMemory(["convert", "text:text", schema, "Root"], enc('(a = 5, b = "x")'));
          expect([text.code, dec(text.stdout), text.stderr]).toEqual([0, '(a = 5, b = "x")\n', ""]);
        },
      ),
  );

  test.skipIf(!hasCapnp)("errors in imported declarations the root does not use are not reported", () =>
    inTree(
      {
        "dep.capnp":
          "@0xd1e2f3a4b5c6d7f5;\nstruct Good { a @0 :UInt32; }\nstruct Bad { x @0 :Nope; }\n" +
          'const bad :UInt32 = "s";\n',
        "top.capnp": '@0xd1e2f3a4b5c6d7f6;\nusing D = import "dep.capnp";\nstruct Root { g @0 :D.Good; }\n',
      },
      async (root) => {
        const ts = await execCliInMemory(["convert", "text:text", join(root, "top.capnp"), "Root"], enc("(g = (a = 1))"));
        expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "(g = (a = 1))\n", ""]);
      },
    ));

  test.skipIf(!hasCapnp)("a parse error in a struct body drops only that statement", () =>
    inTree(
      { "pe.capnp": "@0xd1e2f3a4b5c6d7f7;\nstruct P {\n  a @0 :UInt32;\n  b c d;\n  c @1 :UInt32;\n}\n" },
      async (root) => {
        const ts = await execCliInMemory(["convert", "text:text", join(root, "pe.capnp"), "P"], enc("(a = 1, c = 2)"));
        expect([ts.code, dec(ts.stdout)]).toEqual([1, "(a = 1, c = 2)\n"]);
        expect(ts.stderr).toContain("pe.capnp:4:7: error: Parse error.");
      },
    ));

  test.skipIf(!hasCapnp)("errors in field declarations are reported and the fields kept", () =>
    inTree(
      {
        "re.capnp":
          "@0xd1e2f3a4b5c6d7fa;\nstruct R {\n  a @0 :UInt32;\n  x @1 :Nope;\n  c @2 :UInt32 = \"s\";\n  d @3 :Dep;\n}\n" +
          "struct Dep { b @0 :Missing; }\n",
      },
      async (root) => {
        const ts = await execCliInMemory(["convert", "text:binary", join(root, "re.capnp"), "R"], enc("(a = 1, c = 2)"));
        expect([ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
          1,
          "0000000003000000000000000100010001000000020000000000000000000000",
        ]);
        expect(ts.stderr).toContain("re.capnp:4:9-13: error: Not defined: Nope");
        expect(ts.stderr).toContain("re.capnp:5:18-21: error: Type mismatch; expected UInt32.");
      },
    ));

  test.skipIf(!hasCapnp)("eval reads a file without an ID that a file with an ID imports", () =>
    inTree(
      {
        "b.capnp": '@0xd1e2f3a4b5c6d7f8;\nusing C = import "c.capnp";\nconst v :UInt32 = C.v;\n',
        "c.capnp": "const v :UInt32 = 23;\n",
        "top.capnp": 'using B = import "b.capnp";\nconst k :UInt32 = B.v;\n',
      },
      async (root) => {
        const ts = await execCliInMemory(["eval", join(root, "top.capnp"), "k"]);
        expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "23\n", ""]);
      },
    ));

  test.skipIf(!hasCapnp)("eval reads files without an ID through the import path", () =>
    inTree(
      {
        "inc/lib/l.capnp": 'using M = import "m.capnp";\nconst v :UInt32 = M.v;\n',
        "inc/lib/m.capnp": "const v :UInt32 = 16;\n",
        "top.capnp": 'using L = import "/lib/l.capnp";\nconst k :UInt32 = L.v;\n',
      },
      async (root) => {
        const ts = await execCliInMemory(["eval", `-I${join(root, "inc")}`, join(root, "top.capnp"), "k"]);
        expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "16\n", ""]);
      },
    ));

  test.skipIf(!hasCapnp)("encode does not report a missing ID of an import the root does not reach", () =>
    inTree(
      {
        "b.capnp": "struct S { x @0 :UInt32; }\n",
        "top.capnp":
          '@0xd1e2f3a4b5c6d7f9;\nusing B = import "b.capnp";\nstruct Good { a @0 :UInt32; }\n' +
          "struct UsesB { s @0 :B.S; }\n",
      },
      async (root) => {
        const ts = await execCliInMemory(["convert", "text:text", join(root, "top.capnp"), "Good"], enc("(a = 1)"));
        expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "(a = 1)\n", ""]);
      },
    ));

  const passedOver = {
    "g.capnp":
      "@0xd1e2f3a4b5c6d7fb;\nstruct Gen(T, U) { t @0 :T; u @1 :U; n @2 :UInt32; }\n" +
      "struct R { a @0 :UInt32; g @1 :Gen(Text); b @2 :UInt32; }\nusing GP = Gen(Text);\n" +
      "struct H { using GP2 = Gen(Text, Text, Text); }\nstruct Q { a @0 :UInt32; c @3 :UInt32; t @4 :Text; }\n",
    "body.capnp": "@0xd1e2f3a4b5c6d7fa;\nstruct S {\n  a @0 :UInt8;\n  b @1 UInt8;\n  c @2 :Text;\n}\n",
  };

  test.skipIf(!hasCapnp).each([
    ["R", "(a = 1, b = 2)", "(a = 1, b = 2)\n", "g.capnp:3:32-41: error: Not enough generic parameters."],
    ["GP", "(n = 3)", "(n = 3)\n", "g.capnp:4:12-21: error: Not enough generic parameters."],
    ["H.GP2", "(n = 3)", "(n = 3)\n", "g.capnp:5:24-45: error: Too many generic parameters."],
    [
      "Q",
      '(a = 1, c = 2, t = "x")',
      '(a = 1, c = 2, t = "x")\n',
      "g.capnp:6:29-30: error: Skipped ordinal @1.  Ordinals must be sequential with no holes.",
    ],
  ])("the root type %s converts past the generic arguments or ordinals it reports", (name, input, output, error) =>
    inTree(passedOver, async (root) => {
      const ts = await execCliInMemory(["convert", "text:text", join(root, "g.capnp"), name], enc(input));
      expect([ts.code, dec(ts.stdout)]).toEqual([1, output]);
      expect(ts.stderr).toContain(error);
    }),
  );

  test.skipIf(!hasCapnp)("a generic field whose argument fails keeps the generic type without arguments", () =>
    inTree(
      {
        "g.capnp":
          "@0xb1d2c3e4f5a6b7d6;\nstruct Gen(T) { t @0 :T; n @1 :UInt32; }\n" +
          "struct R { a @0 :UInt32; g @1 :Gen(Nope); h @2 :Gen(List(Nope2)); b @3 :UInt32; }\n",
      },
      async (root) => {
        const input = "(a = 1, g = (n = 3), h = (n = 4), b = 2)";
        const ts = await execCliInMemory(["convert", "text:text", join(root, "g.capnp"), "R"], enc(input));
        expect([ts.code, dec(ts.stdout)]).toEqual([1, `${input}\n`]);
        expect(ts.stderr.split("\n").filter((line) => line !== "").map((line) => line.replace(/^.*\/g\.capnp/, "g.capnp"))).toEqual([
          "g.capnp:3:36-40: error: Not defined: Nope",
          "g.capnp:3:58-63: error: Not defined: Nope2",
          "g.capnp:3:53-57: error: 'List' requires exactly one parameter.",
        ]);
      },
    ));

  test.skipIf(!hasCapnp)("a parse error drops the member and the struct keeps the order of its ordinals", () =>
    inTree(passedOver, async (root) => {
      const ts = await execCliInMemory(["encode", join(root, "body.capnp"), "S"], enc('(a = 1, c = "q")'));
      expect(ts.code).toBe(1);
      expect(Buffer.from(ts.stdout).toString("hex")).toBe(
        "00000000040000000000000001000100010000000000000001000000120000007100000000000000",
      );
      expect(ts.stderr).toContain("body.capnp:4:13: error: Parse error.");
      expect(ts.stderr).toContain("body.capnp:5:6-7: error: Skipped ordinal @1.  Ordinals must be sequential with no holes.");
    }));

  const kept = {
    "a.capnp":
      "@0xb1d2c3e4f5a6b7d3;\nstruct Root { a @0 :UInt32; b @1 :dep; c @2 :Twice; d @3 :BadId; }\n" +
      "struct dep { x @0 :UInt32; }\nstruct Twice { x @0 :UInt32; }\nstruct Twice { y @0 :Text; }\n" +
      "struct BadId @0x12 { x @0 :Text; }\n",
    "b.capnp":
      "@0xb1d2c3e4f5a6b7d4;\n" +
      "struct Root { a @0 :UInt32; Bad @1 :UInt32; e @2 :E = Foo; s @3 :Sub = (Bad = 4); }\n" +
      "enum E { zero @0; Foo @1; }\nstruct Sub { Bad @0 :UInt8; }\n",
    "top.capnp": '@0xd1e2f3a4b5c6d7fc;\nusing L = import "/lib.capnp";\nstruct T {\n  a @0 :UInt8;\n  l @1 :L.Lib;\n}\n',
  };

  test.skipIf(!hasCapnp)("declarations with an invalid ID, a lower-case type name or a second definition are kept", () =>
    inTree(kept, async (root) => {
      const input = '(a = 1, b = (x = 2), c = (x = 3), d = (x = "q"))';
      const ts = await execCliInMemory(["convert", "text:text", join(root, "a.capnp"), "Root"], enc(input));
      expect([ts.code, dec(ts.stdout)]).toEqual([1, `${input}\n`]);
      expect(ts.stderr).toContain("a.capnp:3:8-11: error: Type names must begin with a capital letter.");
      expect(ts.stderr).toContain("a.capnp:5:8-13: error: 'Twice' is already defined in this scope.");
      expect(ts.stderr).not.toContain("Not defined");
    }));

  test.skipIf(!hasCapnp)("fields and enumerants with a capital first letter keep their names", () =>
    inTree(kept, async (root) => {
      const ts = await execCliInMemory(["convert", "text:json", join(root, "b.capnp"), "Root"], enc("(a = 1, Bad = 2)"));
      expect([ts.code, dec(ts.stdout)]).toEqual([1, '{"a": 1, "Bad": 2, "e": "Foo"}\n']);
      expect(ts.stderr).toContain("b.capnp:4:14-17: error: Non-type names must begin with a lower-case letter.");
    }));

  test.skipIf(!hasCapnp)("an alias of a lower-case type name is kept with the type", () =>
    inTree(
      {
        "depparse.capnp":
          "@0xd1d2c3e4f5a6b7c8;\nstruct Root { a @0 :UInt32; d @1 :Dep; }\nconst k :UInt32 = 7;\n" +
          "struct dep { b @0 :UInt32; }\nusing Dep = dep;\n",
      },
      async (root) => {
        const ts = await execCliInMemory(["encode", join(root, "depparse.capnp"), "Root"], enc("(a = 3)"));
        expect([ts.code, Buffer.from(ts.stdout).toString("hex")]).toEqual([
          1,
          "0000000003000000000000000100010003000000000000000000000000000000",
        ]);
        expect(
          ts.stderr.split("\n").filter((line) => line !== "").map((line) => line.replace(/^.*\/depparse/, "depparse")),
        ).toEqual([
          "depparse.capnp:4:8-11: error: Type names must begin with a capital letter.",
          "depparse.capnp:5:7-10: error: Non-type names must begin with a lower-case letter.",
        ]);
      },
    ));

  test.skipIf(!hasCapnp)("an alias whose import fails is not defined and the field reads as Void", () =>
    inTree(kept, async (root) => {
      const ts = await execCliInMemory(["convert", "text:text", join(root, "top.capnp"), "T"], enc("(a = 1)"));
      expect([ts.code, dec(ts.stdout)]).toEqual([1, "(a = 1, l = void)\n"]);
      expect(ts.stderr).toContain("top.capnp:2:18-30: error: Import failed: /lib.capnp");
      expect(ts.stderr).toContain("top.capnp:5:9-10: error: Not defined: L");
    }));

  test.skipIf(!hasCapnp)("a missing ID of the top file comes first and not after a parse error", () =>
    inTree(
      {
        "noid.capnp": 'using L = import "/lib.capnp";\nstruct T {\n  a @0 :UInt8;\n  l @1 :L.Lib;\n}\n',
        "parse.capnp": "struct T { a @0 :UInt8; b @1 UInt8; c @2 :UInt8; }\n",
      },
      async (root) => {
        const noid = await execCliInMemory(["encode", join(root, "noid.capnp"), "T"], enc("(a = 1)"));
        const lines = noid.stderr.trim().split("\n");
        expect(lines).toHaveLength(3);
        expect(lines[0]).toMatch(/noid\.capnp:1:1: error: File does not declare an ID\./);
        expect(lines[1]).toContain("noid.capnp:1:18-30: error: Import failed: /lib.capnp");
        const parse = await execCliInMemory(["encode", join(root, "parse.capnp"), "T"], enc("(a = 1)"));
        expect(parse.code).toBe(1);
        expect(parse.stderr).toContain("parse.capnp:1:35: error: Parse error.");
        expect(parse.stderr).not.toContain("does not declare an ID");
      },
    ));

  const lazyTypes = {
    "l.capnp":
      "@0xb1d2c3e4f5a6b7d2;\nstruct Root { a @0 :UInt32; m @1 :Mid; d @2 :Dep; }\n" +
      "struct Mid { x @0 :UInt32; d @1 :Dep2; }\nstruct Dep { b @0 :Nope; }\nstruct Dep2 { b @0 :Nope2; }\n",
    "leaf.capnp": "struct Leaf { z @0 :UInt8; }\n",
    "mid.capnp": '@0xa1b2c3d4e5f60711;\nusing L = import "leaf.capnp";\nstruct Mid { l @0 :L.Leaf; }\n',
    "top.capnp": '@0xa1b2c3d4e5f60710;\nusing M = import "mid.capnp";\nstruct T { a @0 :UInt8; m @1 :M.Mid; }\n',
  };

  test.skipIf(!hasCapnp).each([
    ["encode", [], "00000000040000000000000001000200050000000000000000000000000000000000000000000000", []],
    ["convert", ["text:text"], "(a = 5)\n", ["l.capnp:4:20-24: error: Not defined: Nope"]],
    [
      "convert",
      ["text:json"],
      '{"a": 5}\n',
      ["l.capnp:4:20-24: error: Not defined: Nope", "l.capnp:5:21-26: error: Not defined: Nope2"],
    ],
  ])("%s %j reports the errors of the structs it loads", (cmd, spec, output, errors) =>
    inTree(lazyTypes, async (root) => {
      const ts = await execCliInMemory([cmd, ...spec, join(root, "l.capnp"), "Root"], enc("(a = 5)"));
      const out = cmd === "encode" ? Buffer.from(ts.stdout).toString("hex") : dec(ts.stdout);
      expect([ts.code, out]).toEqual([errors.length > 0 ? 1 : 0, output]);
      expect(ts.stderr.split("\n").filter((line) => line !== "").map((line) => line.replace(/^.*\/(l\.capnp)/, "$1"))).toEqual(
        errors,
      );
    }),
  );

  test.skipIf(!hasCapnp)("a file without an ID is reported once a struct that names its type loads", () =>
    inTree(lazyTypes, async (root) => {
      const encoded = await execCliInMemory(["encode", join(root, "top.capnp"), "T"], enc("(a = 1)"));
      expect([encoded.code, encoded.stderr]).toEqual([0, ""]);
      const text = await execCliInMemory(["convert", "text:text", join(root, "top.capnp"), "T"], enc("(a = 1)"));
      expect([text.code, dec(text.stdout)]).toEqual([1, "(a = 1)\n"]);
      expect(text.stderr).toMatch(/leaf\.capnp:1:1: error: File does not declare an ID\./);
    }));

  test.skipIf(!hasCapnp)("eval reports only the error of the evaluated constant", () =>
    inTree({ "top.capnp": 'const bad :UInt32 = "x";\nconst k :UInt32 = "y";\n' }, async (root) => {
      const ts = await execCliInMemory(["eval", join(root, "top.capnp"), "k"]);
      expect(ts.code).toBe(1);
      expect(ts.stderr).toContain("top.capnp:2:19-22: error: Type mismatch; expected UInt32.");
      expect(ts.stderr).not.toContain("top.capnp:1:");
    }));


  test.skipIf(!hasCapnp)("a relative import or embed escaping cwd is refused like capnp, however it is spelled", () =>
    inTree(
      {
        "dep.capnp": "@0x9400000000000001;\nstruct Dep { x @0 :UInt32; }\n",
        "child/main.capnp": '@0x9400000000000002;\nusing D = import "../dep.capnp";\nstruct Main { d @0 :D.Dep; }\n',
        "child/hex.capnp": '@0x9400000000000007;\nusing D = import "\\x2e\\x2e/dep.capnp";\nstruct Main { d @0 :D.Dep; }\n',
        "child/oct.capnp": '@0x9400000000000008;\nusing D = import "\\56\\056/dep.capnp";\nstruct Main { d @0 :D.Dep; }\n',
        "child/embed.capnp": '@0x9400000000000009;\nconst c :Data = embed "../dep.capnp";\nstruct Main { d @0 :Data = .c; }\n',
        "child/unused.capnp":
          '@0x940000000000000a;\nusing D = import "../dep.capnp";\nconst c :Data = embed "../dep.capnp";\nstruct Main { d @0 :UInt32; }\n',
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          for (const file of ["main", "hex", "oct", "embed"]) {
            const ts = await execCliInMemory(["convert", "text:text", `${file}.capnp`, "Main"], enc("()"));
            expect([file, ts.code, dec(ts.stdout)]).toEqual([file, 1, ""]);
            expect(ts.stderr).toContain('can\'t use ".." to break out of starting directory');
            expect(ts.stderr).not.toContain("__capnp_ts_escape");
          }
          const lazy = await execCliInMemory(["convert", "text:text", "unused.capnp", "Main"], enc("(d = 1)"));
          expect([lazy.code, dec(lazy.stdout), lazy.stderr]).toEqual([0, "(d = 1)\n", ""]);
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("an escaping import is refused when the path with the first `..` folded away names a file", () =>
    inTree({ "dep.capnp": "@0x940000000000000b;\nstruct Dep { x @0 :UInt32; }\n" }, async (root) => {
      mkdirSync(join(root, "child"));
      writeFileSync(
        join(root, "child", "main.capnp"),
        `@0x940000000000000c;\nusing D = import "../${root.slice(1)}/dep.capnp";\nstruct Main { d @0 :D.Dep; }\n`,
      );
      const prev = process.cwd();
      process.chdir(join(root, "child"));
      try {
        const ts = await execCliInMemory(["convert", "text:text", "main.capnp", "Main"], enc("(d = (x = 1))"));
        expect([ts.code, dec(ts.stdout)]).toEqual([1, ""]);
        expect(ts.stderr).toContain('can\'t use ".." to break out of starting directory');
      } finally {
        process.chdir(prev);
      }
    }));

  test.skipIf(!hasCapnp)("wrapper schema handles UTF-8 and quoted filenames", () =>
    inTree(
      {
        "café/gen.capnp": "@0x9400000000000003;\nstruct Box(T) { val @0 :T; }\nusing BoxText = Box(Text);\n",
        'q"dir/g"1.capnp': "@0x9400000000000004;\nstruct Box(T) { val @0 :T; }\nusing BoxText = Box(Text);\n",
      },
      async (root) => {
        for (const rel of ["café/gen.capnp", 'q"dir/g"1.capnp']) {
          const ts = await execCliInMemory(["convert", "text:text", join(root, rel), "BoxText"], enc('(val = "ok")'));
          expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, '(val = "ok")\n', ""]);
        }
      },
    ));

  test.skipIf(!hasCapnp)("a struct shadowing a builtin type name resolves as root", () =>
    inTree({ "s.capnp": "@0x9400000000000005;\nstruct Text { v @0 :UInt32; }\n" }, async (root) => {
      const ts = await execCliInMemory(["convert", "text:text", join(root, "s.capnp"), "Text"], enc("(v = 7)"));
      expect([ts.code, dec(ts.stdout), ts.stderr]).toEqual([0, "(v = 7)\n", ""]);
    }));

  test.skipIf(!hasCapnp)("a kept field with both a bad type and a default still converts", () =>
    inTree(
      { "f.capnp": "@0x9400000000000006;\nstruct BadBoth { a @0 :UInt32; b @1 :NoSuchType = 123; c @2 :UInt32; }\n" },
      async (root) => {
        const ts = await execCliInMemory(["convert", "text:text", join(root, "f.capnp"), "BadBoth"], enc("(a = 1, c = 2)"));
        expect([ts.code, dec(ts.stdout)]).toEqual([1, "(a = 1, b = void, c = 2)\n"]);
        expect(ts.stderr).toContain("Not defined: NoSuchType");
      },
    ));

  test.skipIf(!hasCapnp)("a kept field whose default holds a comment or backtick line with `;` still converts", () =>
    inTree(
      {
        "c.capnp":
          "@0x940000000000000d;\nstruct BadBoth {\n  a @0 :UInt32;\n  b @1 :NoSuchType = 123 # note; more\n  ;\n  c @2 :UInt32;\n}\n",
        "t.capnp": "@0x940000000000000e;\nstruct BadBoth {\n  a @0 :UInt32;\n  b @1 :NoSuchType = `x; y\n  ;\n  c @2 :UInt32;\n}\n",
      },
      async (root) => {
        for (const file of ["c.capnp", "t.capnp"]) {
          const ts = await execCliInMemory(["convert", "text:text", join(root, file), "BadBoth"], enc("(a = 1, c = 2)"));
          expect([file, ts.code, dec(ts.stdout)]).toEqual([file, 1, "(a = 1, b = void, c = 2)\n"]);
          expect(ts.stderr).toBe(`${join(root, file)}:4:9-19: error: Not defined: NoSuchType`);
        }
      },
    ));

  test.skipIf(!hasCapnp)("literal absolute imports and embeds without `-I/` are refused", () =>
    inTree(
      {
        "outside.capnp": "@0x9400000000000010;\nstruct Out { v @0 :UInt32 = 7; }\n",
        "secret.txt": "TOP_SECRET_DATA",
      },
      async (root) => {
        mkdirSync(join(root, "child"));
        const outPath = join(root, "outside.capnp");
        const secPath = join(root, "secret.txt");
        writeFileSync(
          join(root, "child", "abs-imp.capnp"),
          `@0x9400000000000011;\nusing O = import "${outPath}";\nstruct Main { o @0 :O.Out; }\n`,
        );
        writeFileSync(
          join(root, "child", "abs-gen.capnp"),
          `@0x9400000000000012;\nusing O = import "${outPath}";\nstruct Box(T) { v @0 :T; }\nusing Main = Box(O.Out);\n`,
        );
        writeFileSync(
          join(root, "child", "abs-embed.capnp"),
          `@0x9400000000000013;\nconst s :Text = embed "${secPath}";\nstruct Main { s @0 :Text = .s; }\n`,
        );
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          for (const file of ["abs-imp.capnp", "abs-gen.capnp"]) {
            const ts = await execCliInMemory(["convert", "text:text", file, "Main"], enc("()"));
            expect([file, ts.code]).toEqual([file, 1]);
            expect(ts.stderr).toContain(`Import failed: ${outPath}`);
          }
          const emb = await execCliInMemory(["convert", "text:text", "abs-embed.capnp", "Main"], enc("()"));
          expect([emb.code, dec(emb.stdout)]).not.toEqual([0, '(s = "TOP_SECRET_DATA")\n']);
          expect(emb.code).toBe(1);
          expect(emb.stderr).toContain(`Couldn't read file for embed: ${secPath}`);
          const ev = await execCliInMemory(["eval", "abs-embed.capnp", "s"], new Uint8Array());
          expect([ev.code, dec(ev.stdout)]).toEqual([1, ""]);
          expect(ev.stderr).toContain(`Couldn't read file for embed: ${secPath}`);
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("`import` and `embed` with a `#` comment before the path stay contained", () =>
    inTree(
      {
        "dep.capnp": "@0x9400000000000014;\nstruct Dep { x @0 :UInt32; }\n",
        "child/instart.capnp": "@0x9400000000000015;\nstruct In { x @0 :UInt32 = 5; }\n",
        "child/cmt-imp.capnp":
          '@0x9400000000000016;\nusing D = import # note\n  "../dep.capnp";\nstruct Main { d @0 :D.Dep; }\n',
        "child/cmt-embed.capnp":
          '@0x9400000000000017;\nconst c :Data = embed # note\n  "../dep.capnp";\nstruct Main { d @0 :Data = .c; }\n',
        "child/cmt-valid.capnp":
          'using I = import # note\n  "instart.capnp";\nstruct Main { i @0 :I.In; }\n',
        "child/abs-dotdot.capnp":
          '@0x9400000000000018;\nusing D = import "/../dep.capnp";\nstruct Main { d @0 :D.Dep; }\n',
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          for (const file of ["cmt-imp.capnp", "cmt-embed.capnp"]) {
            const ts = await execCliInMemory(["convert", "text:text", file, "Main"], enc("()"));
            expect([file, ts.code, dec(ts.stdout)]).toEqual([file, 1, ""]);
            expect(ts.stderr).toContain('can\'t use ".." to break out of starting directory');
          }
          const valid = await execCliInMemory(["convert", "text:text", "cmt-valid.capnp", "Main"], enc("(i = (x = 9))"));
          expect([valid.code, dec(valid.stdout)]).toEqual([1, "(i = (x = 9))\n"]);
          expect(valid.stderr).toContain("File does not declare an ID");
          expect(valid.stderr).not.toContain("Import failed");
          expect(valid.stderr).not.toContain("capnp-ts-root-");
          expect(valid.stderr).not.toContain("__capnp_ts_escape_");
          const absDd = await execCliInMemory(["convert", "text:text", `-I${join(root, "child")}`, "abs-dotdot.capnp", "Main"], enc("()"));
          expect([absDd.code, dec(absDd.stdout)]).toEqual([1, ""]);
          expect(absDd.stderr).toContain('can\'t use ".." to break out of starting directory');
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("a `#` run after `import` or `embed` with no path scans in linear time", () =>
    inTree(
      {
        "child/hashes.capnp": `struct Main { x @0 :UInt32; }\nconst c :Data = embed #${"#".repeat(40)}\n;\nusing I = import #${"#".repeat(40)}\n;\n`,
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          const start = performance.now();
          const ts = await execCliInMemory(["convert", "text:text", "hashes.capnp", "Main"], enc("()"));
          const ev = await execCliInMemory(["eval", "hashes.capnp", "c"], new Uint8Array());
          expect(performance.now() - start).toBeLessThan(20_000);
          expect([ts.code, ev.code]).toEqual([1, 1]);
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("a file found through `-I` cannot climb out of its directory", () =>
    inTree(
      {
        "outside.capnp": "@0x9400000000000020;\nstruct Out { v @0 :UInt32; }\n",
        "secret.txt": "TOP_SECRET_DATA",
        "inc/lib-imp.capnp": '@0x9400000000000021;\nusing O = import "../outside.capnp";\nstruct Lib { o @0 :O.Out; }\n',
        "inc/lib-embed.capnp": '@0x9400000000000022;\nconst s :Text = embed "../secret.txt";\nstruct Lib { s @0 :Text = .s; }\n',
        "inc/lib-noid.capnp": 'using O = import "../outside.capnp";\nstruct Lib { o @0 :O.Out; }\n',
        "child/imp.capnp": 'using L = import "/lib-imp.capnp";\nstruct Main { l @0 :L.Lib; }\n',
        "child/embed.capnp": 'using L = import "/lib-embed.capnp";\nstruct Main { l @0 :L.Lib; }\n',
        "child/noid.capnp": '@0x9400000000000023;\nusing L = import "/lib-noid.capnp";\nstruct Main { l @0 :L.Lib; }\n',
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          for (const file of ["imp.capnp", "embed.capnp", "noid.capnp"]) {
            const ts = await execCliInMemory(["convert", "text:text", `-I${join(root, "inc")}`, file, "Main"], enc("()"));
            expect([file, ts.code, dec(ts.stdout)]).toEqual([file, 1, ""]);
            expect(ts.stderr).toContain('can\'t use ".." to break out of starting directory');
            expect(ts.stderr).not.toContain("TOP_SECRET_DATA");
          }
          const ev = await execCliInMemory(["eval", `-I${join(root, "inc")}`, "embed.capnp", "L"], new Uint8Array());
          expect([ev.code, dec(ev.stdout)]).toEqual([1, ""]);
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("`-I`, built-in and relative imports of copied files resolve as in capnp", () =>
    inTree(
      {
        "inc/lib.capnp": 'using D = import "sub/dep.capnp";\nstruct Lib { d @0 :D.Dep; }\n',
        "inc/sub/dep.capnp": "@0x9400000000000030;\nstruct Dep { x @0 :UInt32; }\nconst blob :Data = embed \"blob.bin\";\n",
        "inc/sub/blob.bin": "BLOB",
        "child/near.capnp": "@0x9400000000000031;\nstruct Near { y @0 :UInt32; }\n",
        "child/main.capnp":
          'using Cxx = import "/capnp/c++.capnp";\n$Cxx.namespace("m");\nusing L = import "/lib.capnp";\nusing N = import "near.capnp";\nstruct Main { l @0 :L.Lib; n @1 :N.Near; }\nconst b :Data = L.D.blob;\n',
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          const args = [`-I${join(root, "inc")}`, "main.capnp"];
          const ts = await execCliInMemory(["convert", "text:text", ...args, "Main"], enc("(l = (d = (x = 3)), n = (y = 4))"));
          expect([ts.code, dec(ts.stdout)]).toEqual([1, "(l = (d = (x = 3)), n = (y = 4))\n"]);
          expect(ts.stderr).toContain("File does not declare an ID");
          expect(ts.stderr).not.toContain("Import failed");
          const ev = await execCliInMemory(["eval", ...args, "b"], new Uint8Array());
          expect([ev.code, dec(ev.stdout), ev.stderr]).toEqual([0, '"BLOB"\n', ""]);
          for (const out of [ts.stderr, ev.stderr]) {
            expect(out).not.toContain("capnp-ts-");
            expect(out).not.toContain("__capnp_ts_escape_");
          }
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("a UTF-8 BOM before the path of `import` or `embed` is read as capnp reads it", () =>
    inTree(
      {
        "outside.capnp": "@0x9400000000000040;\nstruct Out { v @0 :UInt32 = 7; }\n",
        "secret.txt": "TOP_SECRET_DATA",
        "child/instart.capnp": "@0x9400000000000041;\nstruct In { x @0 :UInt32; }\n",
      },
      async (root) => {
        const bom = "\u00ef\u00bb\u00bf";
        const put = (name: string, text: string) => writeFileSync(join(root, "child", name), Buffer.from(text, "latin1"));
        put("bom-imp.capnp", `using O = import${bom}"../outside.capnp";\nstruct Main { o @0 :O.Out; }\n`);
        put("bom-embed.capnp", `@0x9400000000000042;\nconst s :Data = embed${bom}"../secret.txt";\nstruct Main { d @0 :Data = .s; }\n`);
        put("bom-valid.capnp", `using I = import${bom} # note\n${bom}"instart.capnp";\nstruct Main { i @0 :I.In; }\n`);
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          for (const [file, args] of [
            ["bom-imp.capnp", ["convert", "text:text", "bom-imp.capnp", "Main"]],
            ["bom-embed.capnp", ["eval", "bom-embed.capnp", "s"]],
          ] as const) {
            const ts = await execCliInMemory([...args], enc("()"));
            expect([file, ts.code, dec(ts.stdout)]).toEqual([file, 1, ""]);
            expect(ts.stderr).toContain('can\'t use ".." to break out of starting directory');
          }
          const valid = await execCliInMemory(["convert", "text:text", "bom-valid.capnp", "Main"], enc("(i = (x = 9))"));
          expect([valid.code, dec(valid.stdout)]).toEqual([1, "(i = (x = 9))\n"]);
          expect(valid.stderr).toContain("File does not declare an ID");
          expect(valid.stderr).not.toContain("Import failed");
        } finally {
          process.chdir(prev);
        }
      },
    ));

  test.skipIf(!hasCapnp)("an embed of a file that is also copied reads the file", () =>
    inTree(
      {
        "b.capnp": "struct B { x @0 :UInt32; }\n",
        "a.capnp":
          'using B = import "b.capnp";\nconst s :Text = embed "b.capnp";\nstruct Box(T) { b @0 :B.B; t @1 :T; }\nconst c :Box(Text) = (t = .s);\n',
      },
      async (root) => {
        const ts = await execCliInMemory(["eval", join(root, "a.capnp"), "c"]);
        const cpp = execCapnp(["eval", join(root, "a.capnp"), "c"]);
        expect([ts.code, dec(ts.stdout)]).toEqual([cpp.code, dec(cpp.stdout)]);
        expect(dec(ts.stdout)).toContain("struct B {");
        expect(dec(ts.stdout)).not.toContain("@0x");
      },
    ));

  test.skipIf(!hasCapnp)("a file reached at 2 paths through a directory link stays 1 file", () =>
    inTree(
      {
        "sub/x.capnp": "@0x9400000000000050;\nstruct X { v @0 :UInt32; }\n",
        "top.capnp":
          '@0x9400000000000051;\nusing A = import "sub/x.capnp";\nusing B = import "sub2/x.capnp";\nstruct Box(T) { a @0 :A.X; b @1 :B.X; t @2 :T; }\n',
        "noid.capnp": 'using A = import "sub/x.capnp";\nusing B = import "sub2/x.capnp";\nstruct Main { a @0 :A.X; b @1 :B.X; }\n',
      },
      async (root) => {
        symlinkSync("sub", join(root, "sub2"));
        for (const [file, type, input] of [
          ["top.capnp", "Box(Text)", '(a = (v = 1), b = (v = 2), t = "q")'],
          ["noid.capnp", "Main", "(a = (v = 1), b = (v = 2))"],
        ] as const) {
          const args = ["convert", "text:text", join(root, file), type];
          const ts = await execCliInMemory(args, enc(input));
          const cpp = execCapnp(args, enc(input));
          expect([file, ts.code, dec(ts.stdout)]).toEqual([file, cpp.code, dec(cpp.stdout)]);
          expect(ts.stderr).not.toContain("Duplicate ID");
          expect(ts.stderr).not.toContain("Parse error");
        }
      },
    ));

  test.skipIf(!hasCapnp)("an error in a file whose name holds `:<row>:<column>: ` names the file", () =>
    inTree(
      {
        "q:1:2: z.capnp": "struct Main { v @0 :UInt32; bad @1 :Nope; }\n",
        "r:3:4: w.capnp": "@0x9400000000000052;\nstruct W { v @0 :UInt32; bad @1 :Nope; }\n",
        "top.capnp": 'using W = import "r:3:4: w.capnp";\nstruct Main { w @0 :W.W; }\n',
        "x.capnp": "@0x9400000000000053;\nstruct X { v @0 :UInt32; }\n",
        "x.capnp:1:1: y.capnp": "struct Y { bad @0 :Nope; }\n",
        "both.capnp": 'using X = import "x.capnp";\nusing Y = import "x.capnp:1:1: y.capnp";\nstruct Main { x @0 :X.X; y @1 :Y.Y; }\n',
      },
      async (root) => {
        for (const file of ["q:1:2: z.capnp", "top.capnp", "both.capnp"]) {
          const args = ["convert", "text:text", join(root, file), "Main"];
          const ts = await execCliInMemory(args, enc("()"));
          const cpp = execCapnp(args, enc("()"));
          const error = cpp.stderr.split("\n").find((line) => line.includes("Not defined: Nope"));
          expect(error).toBeDefined();
          expect(ts.code).toBe(cpp.code);
          expect(ts.stderr).toContain(error!);
          expect(ts.stderr).not.toMatch(/capnp-ts-root-\w{6}\//);
        }
      },
    ));

  test.skipIf(!hasCapnp)("a missing relative import of a copied file is missing", () =>
    inTree(
      {
        "child/main.capnp": 'using Z = import "0.capnp";\nusing O = import "m0/x.capnp";\nstruct Main { x @0 :Z.T; y @1 :O.T; }\n',
      },
      async (root) => {
        const prev = process.cwd();
        process.chdir(join(root, "child"));
        try {
          const ts = await execCliInMemory(["convert", "text:text", "main.capnp", "Main"], enc("()"));
          expect([ts.code, dec(ts.stdout)]).toEqual([1, "(x = void, y = void)\n"]);
          expect(ts.stderr).toContain("Import failed: 0.capnp");
          expect(ts.stderr).toContain("Import failed: m0/x.capnp");
          expect(ts.stderr).toContain("Not defined: Z");
          expect(ts.stderr).not.toContain("has no member");
          expect(ts.stderr).not.toContain("capnp-ts-");
        } finally {
          process.chdir(prev);
        }
      },
    ));
});
