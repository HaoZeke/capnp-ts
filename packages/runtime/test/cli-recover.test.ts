import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";

// Expected results are capnp 1.6.1 `capnp convert <pair> --quiet
// cli-recover.capnp Root` on the same input. `stderr` is null where capnp
// fails with an uncaught exception, whose stack trace is not compared.

const here = dirname(fileURLToPath(import.meta.url));
const schema = join(here, "golden", "cli-recover.cgr.bin");

interface RecordedCase {
  suite: string;
  name: string;
  pair: string;
  input: string;
  code: number;
  stdout: string;
  stderr: string | null;
}

const recorded = JSON.parse(readFileSync(join(here, "golden", "cli-recover.json"), "utf8")) as {
  inputs: Record<string, string>;
  cases: RecordedCase[];
};

async function convert(
  pair: string,
  stdin: Uint8Array,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const chunks: Buffer[] = [];
  const errs: string[] = [];
  const code = await runCli(["convert", pair, "--quiet", schema, "Root"], {
    stdin,
    stdout: (c) => chunks.push(Buffer.from(c)),
    stderr: (m) => errs.push(m),
  });
  const stderr = errs.length === 0 ? "" : `${errs.join("\n")}\n`;
  return { code, stdout: Buffer.concat(chunks).toString("hex"), stderr };
}

function checkRecorded(select: (c: RecordedCase) => boolean): void {
  const cases = recorded.cases.filter(select);
  test.each(cases.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const stdin = Buffer.from(recorded.inputs[c.input]!, "hex");
    const ts = await convert(c.pair, stdin);
    expect([ts.code, ts.stdout]).toEqual([c.code, c.stdout]);
    if (c.stderr !== null) expect(ts.stderr).toBe(c.stderr);
  });
}

describe("convert reads a root that is not a struct as capnp does", () => {
  checkRecorded((c) => c.suite === "cli-root");
});

const FRAMING = /^m0[1-4]-|^m1[67]-/;

describe("convert writes the fallback for a pointer capnp cannot read", () => {
  checkRecorded((c) => c.suite === "corpus-malformed-cli" && !FRAMING.test(c.name));
});

describe("convert reads a binary stream as capnp's InputStreamMessageReader does", () => {
  checkRecorded(
    (c) =>
      c.suite === "cli-binary-stream" ||
      (c.suite === "corpus-malformed-cli" && FRAMING.test(c.name)),
  );

  test("every message consumes input, so a stream of bad frames ends", async () => {
    // Each frame declares 512 segments and a first segment of 2 words. capnp
    // reads the 2 words anyway, so 16000 bytes give 667 empty messages.
    const frame = Buffer.from("ff01000002000000", "hex");
    const stdin = Buffer.concat(Array.from({ length: 2000 }, () => frame));
    const ts = await convert("binary:binary", stdin);
    expect(ts.code).toBe(1);
    expect(ts.stdout).toBe("0000000001000000fcffffff00000000".repeat(667));
  });
});

describe("convert reads a packed stream as capnp's PackedMessageReader does", () => {
  checkRecorded((c) => c.suite === "cli-packed-stream");
});

describe("convert ends on packed input that capnp never finishes", () => {
  // capnp 1.6.1 never stops on these: a failed packed read leaves the input
  // where it was, so capnp converts the same empty message again and again.
  // `00 10` asks for 16 zero words past the first and `00 ff` for 255.
  // capnp-ts writes what capnp writes first, then stops.
  test.each([
    ["a zero run of 16 words past the end", "0010", "128 <= 0"],
    ["a zero run of 255 words past the end", "00ff0000", "2040 <= 0"],
  ])("%s ends with status 1", async (_name, hex, sizes) => {
    for (const [pair, stdout] of [
      ["packed:binary", "0000000001000000fcffffff00000000"],
      [
        "packed:text",
        Buffer.from(
          "( u8 = 0,\n  i16 = 0,\n  u32 = 0,\n  i64 = 0,\n  f32 = 0,\n  f64 = 0,\n" +
            "  b = false,\n  none = void,\n  color = red )\n",
        ).toString("hex"),
      ],
    ] as const) {
      const ts = await convert(pair, Buffer.from(hex, "hex"));
      expect([pair, ts.code, ts.stdout]).toEqual([pair, 1, stdout]);
      expect(ts.stderr).toContain(
        `Exception description: expected runLength <= outEnd - out [${sizes}]; ` +
          "Packed input did not end cleanly on a segment boundary.\n" +
          "Code location: capnp/serialize-packed.c++:126\n*** END ERROR ***",
      );
      expect(ts.stderr).toContain("packed input does not advance");
    }
  });
});

describe("convert reads flat input shorter than one word as capnp does", () => {
  // capnp 1.6.1 `capnp convert flat:<to> --quiet cli-recover.capnp Root`
  // on 1 to 7 zero bytes writes the empty root, reports the missing root
  // pointer and exits 1.
  const emptyText =
    "( u8 = 0,\n  i16 = 0,\n  u32 = 0,\n  i64 = 0,\n  f32 = 0,\n  f64 = 0,\n" +
    "  b = false,\n  none = void,\n  color = red )\n";
  const emptyJson =
    '{"u8": 0, "i16": 0, "u32": 0, "i64": "0", "f32": 0, "f64": 0, "b": false, "color": "red", "none": null}\n';
  const stderr =
    "*** ERROR CONVERTING PREVIOUS MESSAGE ***\n" +
    "The following error occurred while converting the message above.\n" +
    "This probably means the input data is invalid/corrupted.\n" +
    "Exception description: expected segment != nullptr && " +
    "segment->checkObject(segment->getStartPtr(), ONE * WORDS); Message did not contain a root pointer.\n" +
    "Code location: capnp/message.c++:99\n" +
    "*** END ERROR ***\n";
  test.each([
    ["flat:binary", "0000000001000000fcffffff00000000"],
    ["flat:packed", "10010ffcffffff"],
    ["flat:flat", "fcffffff00000000"],
    ["flat:flat-packed", "0ffcffffff"],
    ["flat:canonical", "fcffffff00000000"],
    ["flat:text", Buffer.from(emptyText).toString("hex")],
    ["flat:json", Buffer.from(emptyJson).toString("hex")],
  ])("%s", async (pair, stdout) => {
    for (const length of [1, 4, 7]) {
      const ts = await convert(pair, new Uint8Array(length));
      expect([length, ts.code, ts.stdout, ts.stderr]).toEqual([length, 1, stdout, stderr]);
    }
  });
});

describe("convert recovers from JSON values capnp recovers from", () => {
  checkRecorded((c) => c.suite === "json-decode" || c.suite === "cli-json-recover");
});
