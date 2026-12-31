/**
 * `capnp-ts convert` with packed input against `capnp convert --quiet` of
 * Cap'n Proto 1.6.1, which reads one `PackedMessageReader` after another
 * until stdin is used up, and `capnp convert --quiet flat-packed:binary`.
 * The expected bytes are that tool's output.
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

  test("a zero run past the first word fails after the message capnp writes", async () => {
    // capnp recovers from this error without consuming input, writes an empty
    // message and does not exit. capnp-ts writes that message once.
    const r = await convert(hex("0010"));
    expect(r.code).toBe(1);
    expect(r.out).toEqual(hex("0000000001000000fcffffff00000000"));
    expect(r.err).toContain("Packed input did not end cleanly on a segment boundary.");
  });
});

describe("capnp convert packed output against C++ 1.6.1", () => {
  test("a message past the first segment keeps the segments capnp writes", async () => {
    // One struct with a 16000-byte Data field whose first byte is 1, in one segment.
    const input = new Uint8Array(16024);
    input.set(hex("00000000d2070000" + "0000000000000100" + "0100000002f40100"));
    input[24] = 1;
    const out: number[] = [];
    const code = await runCli(["convert", "binary:packed"], {
      stdin: input,
      stdout: (chunk) => out.push(...chunk),
      stderr: () => {},
    });
    expect(code).toBe(0);
    const packed: Uint8Array = Uint8Array.from(out);
    expect(packed).toEqual(
      hex(
        "11010203d1074001110201710102f401010100ff00ff00ff00ff00ff00ff00ff00ce",
      ),
    );
  });
});

describe("capnp convert flat-packed input against C++ 1.6.1", () => {
  async function convert(input: Uint8Array): Promise<{ code: number; out: Uint8Array; err: string }> {
    const out: number[] = [];
    const errs: string[] = [];
    const code = await runCli(["convert", "--quiet", "flat-packed:binary"], {
      stdin: input,
      stdout: (chunk) => out.push(...chunk),
      stderr: (m) => errs.push(m),
    });
    return { code, out: Uint8Array.from(out), err: errs.join("\n") };
  }

  test("runs may cross what a segment table would call a segment end", async () => {
    // The first word reads as a table of 2 segments, and the zero run passes its end.
    const r = await convert(hex("1001004e9c0c005cf9"));
    expect(r.code).toBe(0);
    expect(r.out).toEqual(hex("0000000002000000" + "0000000001000000" + "0000000000000000"));
  });

  const rejected: [string, string, string][] = [
    ["ff", "expected end - ptr >= count [1 >= 8]; invalid packed data", "a verbatim tag with no bytes"],
    ["00", "expected ptr < end; invalid packed data", "a zero tag with no count"],
    ["01", "Premature EOF", "a tag one byte short"],
  ];
  for (const [input, message, name] of rejected) {
    test(`${name} fails`, async () => {
      const r = await convert(hex(input));
      expect(r.code).toBe(1);
      expect(r.out.byteLength).toBe(0);
      expect(r.err).toContain(message);
    });
  }
});
