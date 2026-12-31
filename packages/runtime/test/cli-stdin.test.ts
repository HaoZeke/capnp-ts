import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArraySource,
  type ByteSource,
  InputQueue,
  readJsonMessages,
  readRecoveringStream,
  readTextMessages,
} from "../src/cli-stream.ts";
import { splitJsonMessages } from "../src/json.ts";
import { splitTextMessages } from "../src/text.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const cliBin = join(here, "..", "bin", "capnp-ts.mjs");
const schema = join(here, "golden", "addressbook.cgr.bin");
const hasNode = spawnSync("node", ["--version"]).status === 0;

// One AddressBook message, `(people = [(id = 7, name = "ab")])`, and what
// capnp 1.6.1 writes for it.
const FRAME = Buffer.from(
  "AAAAAAkAAAAAAAAAAAABAAEAAAAvAAAABAAAAAEABAAHAAAAAAAAAA0AAAAaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYWIAAAAAAAA=",
  "base64",
);
const PACKED_FRAME = Buffer.from("EAlAAREBL1EEAQQBBxENGgACA2Fi", "base64");
const SHORT_TEXT = Buffer.from(
  '(people = [(id = 7, name = "ab", employment = (unemployed = void))])\n',
);
const PRETTY_TEXT = Buffer.from(
  "( people = [\n    ( id = 7,\n      name = \"ab\",\n      employment = (unemployed = void) ) ] )\n",
);

interface StreamCase {
  name: string;
  args: string[];
  unit: Buffer;
  expected: Buffer;
}

const STREAM_CASES: StreamCase[] = [
  { name: "decode", args: ["decode", schema, "AddressBook"], unit: FRAME, expected: PRETTY_TEXT },
  {
    name: "decode --packed",
    args: ["decode", "--packed", "--short", schema, "AddressBook"],
    unit: PACKED_FRAME,
    expected: SHORT_TEXT,
  },
  {
    name: "encode",
    args: ["encode", schema, "AddressBook"],
    unit: Buffer.from('(people = [(id = 7, name = "ab")])\n'),
    expected: FRAME,
  },
  {
    name: "convert json:packed",
    args: ["convert", "json:packed", schema, "AddressBook"],
    unit: Buffer.from('{"people": [{"id": 7, "name": "ab"}]}\n'),
    expected: PACKED_FRAME,
  },
  {
    name: "convert binary:text",
    args: ["convert", "binary:text", "--short", schema, "AddressBook"],
    unit: FRAME,
    expected: SHORT_TEXT,
  },
];

/**
 * Feed `unit` repeatedly without closing stdin until 3 messages are written,
 * then close it. Returns whether output came before the end of the input.
 */
function streamWhileOpen(
  runtime: string,
  c: StreamCase,
): Promise<{ early: boolean; status: number | null; stdout: Buffer; units: number }> {
  return new Promise((done) => {
    const p = spawn(runtime, [cliBin, ...c.args], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let units = 0;
    let early = false;
    let ended = false;
    const batch = Buffer.concat(Array.from({ length: 64 }, () => c.unit));
    const finish = () => {
      if (ended) return;
      ended = true;
      clearInterval(feeder);
      p.stdin.end();
    };
    p.stdout.on("data", (d: Buffer) => {
      out.push(d);
      outBytes += d.byteLength;
      if (!ended && outBytes >= 3 * c.expected.byteLength) {
        early = true;
        finish();
      }
    });
    p.stdin.on("error", () => {});
    const started = Date.now();
    const feeder = setInterval(() => {
      if (Date.now() - started > 10_000) return finish();
      p.stdin.write(batch);
      units += 64;
    }, 5);
    p.on("close", (status) => done({ early, status, stdout: Buffer.concat(out), units }));
  });
}

const runtimes: [string, string][] = [["bun", process.execPath]];
if (hasNode) runtimes.push(["node", "node"]);

describe("the CLI writes each message before it reads the rest of stdin", () => {
  if (hasNode && !existsSync(join(here, "..", "dist", "cli.js"))) {
    spawnSync("bun", ["run", "--filter", "@haozeke/capnp", "build"], { cwd: repoRoot });
  }
  for (const [runtimeName, runtime] of runtimes) {
    test.each(STREAM_CASES.map((c) => [c.name, c] as const))(
      `${runtimeName} %s`,
      async (_name, c) => {
        const r = await streamWhileOpen(runtime, c);
        expect(r.early).toBe(true);
        expect(r.status).toBe(0);
        expect(r.stdout.equals(Buffer.concat(Array.from({ length: r.units }, () => c.expected)))).toBe(
          true,
        );
      },
      30_000,
    );
  }
});

/**
 * Feed frames for `ms` while nothing reads stdout and return the bytes the
 * CLI took from stdin.
 */
function feedWithoutReading(runtime: string, ms: number): Promise<number> {
  return new Promise((done) => {
    const p = spawn(runtime, [cliBin, "decode", schema, "AddressBook"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    p.stdout.pause();
    p.stdin.on("error", () => {});
    const batch = Buffer.concat(Array.from({ length: 1024 }, () => FRAME));
    let accepted = 0;
    let stopped = false;
    const pump = () => {
      while (!stopped) {
        const ok = p.stdin.write(batch, () => {
          if (!stopped) accepted += batch.byteLength;
        });
        if (!ok) return;
      }
    };
    p.stdin.on("drain", pump);
    pump();
    setTimeout(() => {
      stopped = true;
      p.kill("SIGKILL");
    }, ms);
    p.on("close", () => done(accepted));
  });
}

describe("the CLI waits for a slow reader of stdout", () => {
  for (const [runtimeName, runtime] of runtimes) {
    test(
      runtimeName,
      async () => {
        // Each 88-byte frame gives 95 bytes of text, so a CLI that queued its
        // output would take frames as fast as it converts them.
        const accepted = await feedWithoutReading(runtime, 3000);
        expect(accepted).toBeLessThan(1024 * 1024);
      },
      30_000,
    );
  }
});

/** An endless input that counts the bytes taken from it. */
class EndlessSource implements ByteSource {
  taken = 0;
  private readonly unit: Uint8Array;

  constructor(unit: Uint8Array) {
    this.unit = unit;
  }

  read(dst: Uint8Array, at: number, maxBytes: number): number {
    for (let i = 0; i < maxBytes; i++) {
      dst[at + i] = this.unit[(this.taken + i) % this.unit.byteLength]!;
    }
    this.taken += maxBytes;
    return maxBytes;
  }
}

describe("stdin is read at most one buffer ahead of the message", () => {
  test.each([
    ["binary", FRAME, false],
    ["packed", PACKED_FRAME, true],
  ] as const)("%s", (_name, unit, packed) => {
    const source = new EndlessSource(unit);
    let count = 0;
    for (const m of readRecoveringStream(new InputQueue(source), packed, 128 * 1024 * 1024)) {
      expect(m.error).toBeUndefined();
      m.finish();
      count++;
      expect(source.taken).toBeLessThanOrEqual(count * unit.byteLength + 8192);
      if (count === 2000) break;
    }
  });

  test.each([
    ["text", Buffer.from("(people = [])\n"), readTextMessages],
    ["json", Buffer.from("{}\n"), readJsonMessages],
  ] as const)("%s", (_name, unit, read) => {
    const source = new EndlessSource(unit);
    let count = 0;
    for (const slice of read(new InputQueue(source))) {
      count++;
      expect(slice).toBe(unit.toString("latin1"));
      expect(source.taken).toBeLessThanOrEqual((count + 1) * unit.byteLength + 8192);
      if (count === 5000) break;
    }
  });
});

test("input in memory is read whole as a view of the caller's bytes", () => {
  const bytes = new Uint8Array(20000).map((_, i) => i & 0xff);
  const queue = new InputQueue(new ArraySource(bytes));
  expect(queue.peek(8192).byteLength).toBe(8192);
  const head = new Uint8Array(3);
  expect(queue.read(head, 0, 3)).toBe(3);
  const rest = queue.readAll();
  expect(rest.buffer).toBe(bytes.buffer);
  expect(rest.byteOffset).toBe(3);
  expect(rest.byteLength).toBe(19997);
  expect(queue.readAll().byteLength).toBe(0);
});

describe("text and JSON input read in pieces splits as the whole input does", () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const randomInput = (alphabet: string[]) =>
    Array.from({ length: 30000 }, () => alphabet[rnd(alphabet.length)]).join("");
  const read = (input: string, f: typeof readTextMessages) =>
    Array.from(f(new InputQueue(new ArraySource(Buffer.from(input, "latin1")))));

  test("text", () => {
    for (let i = 0; i < 40; i++) {
      const input = randomInput(["(", ")", "(", ")", "#", "\n", "a", " ", '"', "\xff"]);
      expect(read(input, readTextMessages)).toEqual(splitTextMessages(input));
    }
  });

  test("json", () => {
    for (let i = 0; i < 40; i++) {
      const input = randomInput(["{", "}", "{", "}", "#", "/", "\n", "a", " ", '"', "\xff"]);
      expect(read(input, readJsonMessages)).toEqual(splitJsonMessages(input));
    }
  });
});
