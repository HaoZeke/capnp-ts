/**
 * `pack` picks its word loop by runtime: Bun packs byte by byte, and Node
 * reads each word as 2 halves. The rest of the suite runs in Bun, so these
 * tests start Node on the sources and compare its packed bytes with Bun's.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { storeU32 } from "../src/endian.ts";
import { pack } from "../src/packed.ts";

const here = dirname(fileURLToPath(import.meta.url));
const packedSource = join(here, "..", "src", "packed.ts");

/** Node removes types without a flag from 22.18 and 23.6 on. */
function removesTypes(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major > 23;
}

const node = spawnSync("node", ["--version"], { encoding: "utf8" });
const usable = node.status === 0 && removesTypes(node.stdout.trim());
// A missing or older Node skips the tests on a developer's machine only.
const run = test.skipIf(!usable && process.env.CI === undefined);

const scratch = mkdtempSync(join(tmpdir(), "capnp-ts-packed-node-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Deterministic PRNG (mulberry32) that gives a whole number below `n`. */
function dice(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** Bytes near the edges of a zero-byte test on a 32-bit half. */
const EDGE_BYTES = [0x01, 0x7f, 0x80, 0x81, 0xfe, 0xff];

/** `count` words. Each run of words has its own density of zero bytes. */
function randomWords(roll: (n: number) => number, count: number): Uint8Array {
  const out = new Uint8Array(count * 8);
  let at = 0;
  while (at < out.length) {
    const zerosInEight = [8, 5, 2, 1, 0][roll(5)]!;
    const words = roll(12) === 0 ? 200 + roll(400) : 1 + roll(5);
    const end = Math.min(out.length, at + words * 8);
    for (; at < end; at++) {
      if (roll(8) < zerosInEight) continue;
      out[at] = roll(3) === 0 ? EDGE_BYTES[roll(EDGE_BYTES.length)]! : 1 + roll(255);
    }
  }
  return out;
}

/** A stream frame: the segment table, then each segment. */
function frame(segments: readonly Uint8Array[]): Uint8Array {
  const table = new Uint8Array(Math.ceil((segments.length + 1) / 2) * 8);
  storeU32(table, 0, segments.length - 1);
  segments.forEach((segment, i) => storeU32(table, 4 + 4 * i, segment.length / 8));
  const out = new Uint8Array(table.length + segments.reduce((n, s) => n + s.length, 0));
  let at = 0;
  for (const piece of [table, ...segments]) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

/** Each input behind its byte length as a little-endian u32. */
function lengthPrefixed(inputs: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(inputs.reduce((n, input) => n + 4 + input.length, 0));
  let at = 0;
  for (const input of inputs) {
    storeU32(out, at, input.length);
    out.set(input, at + 4);
    at += 4 + input.length;
  }
  return out;
}

function splitLengthPrefixed(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = view.getUint32(at, true);
    out.push(bytes.slice(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return out;
}

/** Pack each input in Node and return what Node wrote. */
function packInNode(inputs: readonly Uint8Array[]): Uint8Array[] {
  const inFile = join(scratch, "in.bin");
  const outFile = join(scratch, "out.bin");
  writeFileSync(inFile, lengthPrefixed(inputs));
  const script = `
    import { readFileSync, writeFileSync } from "node:fs";
    const { pack } = await import(${JSON.stringify(pathToFileURL(packedSource).href)});
    if (globalThis.Bun !== undefined) throw new Error("not Node");
    const bytes = readFileSync(${JSON.stringify(inFile)});
    const out = [];
    for (let at = 0; at < bytes.length; ) {
      const length = bytes.readUInt32LE(at);
      const packed = pack(new Uint8Array(bytes.buffer, bytes.byteOffset + at + 4, length));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(packed.length);
      out.push(head, packed);
      at += 4 + length;
    }
    writeFileSync(${JSON.stringify(outFile)}, Buffer.concat(out));
  `;
  const ran = spawnSync("node", ["--input-type=module", "--eval", script], {
    encoding: "utf8",
  });
  expect(ran.stderr).toBe("");
  expect(ran.status).toBe(0);
  return splitLengthPrefixed(new Uint8Array(readFileSync(outFile)));
}

describe("pack in Node", () => {
  run("random words, runs past 255 words, and stream frames match Bun", () => {
    const roll = dice(11);
    const inputs: Uint8Array[] = [];
    for (let i = 0; i < 300; i++) {
      const raw = randomWords(roll, 1 + roll(300));
      raw.fill(0xee, 0, 4); // No segment table begins like this.
      inputs.push(raw);
    }
    for (const byte of [0, 0x01, 0x80, 0xff]) {
      for (const count of [1, 2, 255, 256, 257, 511, 512, 513]) {
        inputs.push(new Uint8Array(count * 8).fill(byte).fill(0xee, 0, 4));
      }
    }
    for (let i = 0; i < 100; i++) {
      const segments = [randomWords(roll, 1 + roll(40))];
      for (let more = roll(5); more > 0; more--) segments.push(randomWords(roll, roll(40)));
      inputs.push(frame(segments));
    }

    const inNode = packInNode(inputs);
    expect(inNode.length).toBe(inputs.length);
    inputs.forEach((input, i) => expect(inNode[i]).toEqual(pack(input)));
  });
});
