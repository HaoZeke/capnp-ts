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
