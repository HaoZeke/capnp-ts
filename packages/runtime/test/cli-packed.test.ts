/**
 * `capnp-ts convert` with packed input against `capnp convert --quiet` of
 * Cap'n Proto 1.6.1, which reads one `PackedMessageReader` after another
 * until stdin is used up. The expected bytes are that tool's output.
 */
import { describe, expect, test } from "bun:test";
import { runCli } from "../src/cli.ts";

const hex = (s: string): Uint8Array =>
  Uint8Array.from(s.match(/../g) ?? [], (x) => Number.parseInt(x, 16));

describe("capnp convert packed input against C++ 1.6.1", () => {
  async function convert(input: Uint8Array): Promise<{ code: number; out: Uint8Array; err: string }> {
    const out: number[] = [];
    const errs: string[] = [];
    const code = await runCli(["convert", "--quiet", "packed:binary"], {
      stdin: input,
      stdout: (chunk) => out.push(...chunk),
      stderr: (m) => errs.push(m),
    });
    return { code, out: Uint8Array.from(out), err: errs.join("\n") };
  }

  const first = hex("0000000002000000" + "0000000001000000" + "2a00000000000000");
  const second = hex("0000000002000000" + "0000000001000000" + "2b00000000000000");

  test("each packed message is converted in turn", async () => {
    const r = await convert(hex("10021001012a" + "10021001012b"));
    expect(r.code).toBe(0);
    expect(r.out).toEqual(Uint8Array.from([...first, ...second]));
  });

  test("a cut second message fails after the first is written", async () => {
    const r = await convert(hex("10021001012a" + "100210"));
    expect(r.code).toBe(1);
    expect(r.out).toEqual(first);
    expect(r.err).toContain("Premature EOF");
  });

  test("a zero run past the first word fails", async () => {
    // capnp recovers from this error without consuming input and does not exit.
    const r = await convert(hex("0010"));
    expect(r.code).toBe(1);
    expect(r.out.byteLength).toBe(0);
    expect(r.err).toContain("Packed input did not end cleanly on a segment boundary.");
  });
});
