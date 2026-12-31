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

describe("convert ends on packed input that capnp never finishes", () => {
  // capnp 1.6.1 never stops on these: `00 10` asks for 16 zero words that
  // never arrive, and the frame of 512 segments is read again and again.
  test.each([
    ["a zero run past the end", "0010"],
    ["a table of 512 segments", "00ff0000"],
  ])("%s ends with status 1", async (_name, hex) => {
    for (const pair of ["packed:text", "packed:binary"]) {
      const ts = await convert(pair, Buffer.from(hex, "hex"));
      expect([pair, ts.code, ts.stdout]).toEqual([pair, 1, ""]);
    }
  });
});

describe("convert recovers from JSON values capnp recovers from", () => {
  checkRecorded((c) => c.suite === "json-decode" || c.suite === "cli-json-recover");
});
