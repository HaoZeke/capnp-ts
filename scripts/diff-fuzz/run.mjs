// Seeded differential fuzz of the built capnp-ts packages against Cap'n Proto C++.
//
// Families:
//   packed  packed streams read by C++ PackedMessageReader against readPackedMessage
//           and readPackedFrame, and against unpack then Message.fromFlat when C++
//           reads the whole input
//   canon   messages with large or shared lists, deep nesting and pointer reuse;
//           C++ canonicalize and isCanonical against canonicalize and isCanonical,
//           with the default traversal limit and with smaller ones
//   cli     `capnp` against `capnp-ts` with the same arguments and stdin
//
// scripts/diff-fuzz.sh builds the oracle and runs this file. Environment:
//   FUZZ_ORACLE      oracle binary built from oracle.c++ (required)
//   CAPNP            capnp CLI of the same release (default: capnp on PATH)
//   FUZZ_RUNTIME     built runtime package directory (default packages/runtime)
//   FUZZ_OUT         directory for case files and mismatches (default build-fuzz)
//   FUZZ_SEED        seed (default 1)
//   FUZZ_PACKED      random packed streams (default 10000)
//   FUZZ_CANON       random messages for canon (default 3000)
//   FUZZ_CLI_MSGS    random Root messages, 16 CLI cases each (default 60)
//   FUZZ_CLI_PACKED  CLI cases built from packed streams C++ reads (default 60)
//   FUZZ_CLI_CANON   CLI cases built from canon messages C++ reads (default 60)
//   FUZZ_CLI_MALFORMED  1 to also give the CLI cut packed streams and messages
//                    with a null or non-struct root or pointers C++ rejects
//                    (default 0; the CLI does not yet write the placeholder
//                    messages C++ writes for them)
//   FUZZ_ONLY        regular expression on family names
//   FUZZ_JOBS        CLI cases run at once (default: available CPUs)
//   FUZZ_TS_TIMEOUT_MS  limit for the capnp-ts side of a library family (default 120000)
//   FUZZ_CLI_TIMEOUT_MS limit for one CLI process (default 10000)
// Exit status 1 when any case differs.

import { spawn, spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HERE = dirname(SELF);
const ROOT = resolve(HERE, "../..");
const env = process.env;

function num(name, dflt) {
  const v = env[name];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
}

const RUNTIME = resolve(env.FUZZ_RUNTIME || join(ROOT, "packages/runtime"));
const DIST = join(RUNTIME, "dist/index.js");

// ---------------------------------------------------------------------------
// Shared helpers.

function rng(seed) {
  let s = seed >>> 0 || 1;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const ri = (n) => Math.floor(rnd() * n);
  const pick = (a) => a[ri(a.length)];
  return { rnd, ri, pick };
}

function fnv(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const sized = (u8) => `${u8.byteLength / 8}:${fnv(u8).toString(16).padStart(8, "0")}`;
const toHex = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("hex");
const fromHex = (h) => new Uint8Array(Buffer.from(h, "hex"));
const clean = (s) => String(s).replace(/[\t\r\n]+/g, " ").slice(0, 300);

function frame(segs) {
  const n = segs.length;
  const head = (4 + 4 * n + 7) & ~7;
  const out = new Uint8Array(head + segs.reduce((a, s) => a + s.byteLength, 0));
  const dv = new DataView(out.buffer);
  dv.setUint32(0, n - 1, true);
  segs.forEach((s, i) => dv.setUint32(4 + 4 * i, s.byteLength / 8, true));
  let at = head;
  for (const s of segs) {
    out.set(s, at);
    at += s.byteLength;
  }
  return out;
}

// Packed encoding of whole words. Runs are cut at a random length so that
// streams also hold runs that stop short of where the C++ packer stops.
function packWords(bytes, r) {
  const out = [];
  const words = bytes.length / 8;
  const zeros = (w) => {
    let z = 0;
    for (let k = 0; k < 8; k++) if (bytes[w * 8 + k] === 0) z++;
    return z;
  };
  const maxRun = () => (r.rnd() < 0.7 ? 255 : 1 + r.ri(4));
  let w = 0;
  while (w < words) {
    let tag = 0;
    const nz = [];
    for (let k = 0; k < 8; k++) {
      const b = bytes[w * 8 + k];
      if (b !== 0) {
        tag |= 1 << k;
        nz.push(b);
      }
    }
    out.push(tag, ...nz);
    w++;
    if (tag === 0) {
      const cap = maxRun();
      let run = 0;
      while (run < cap && w < words && zeros(w) === 8) {
        run++;
        w++;
      }
      out.push(run);
    } else if (tag === 0xff) {
      const cap = maxRun();
      let run = 0;
      while (run < cap && w + run < words && zeros(w + run) <= 1) run++;
      out.push(run);
      for (let k = 0; k < run * 8; k++) out.push(bytes[w * 8 + k]);
      w += run;
    }
  }
  return new Uint8Array(out);
}

// ---------------------------------------------------------------------------
// packed family.

function genPacked(seed, count) {
  const r = rng(seed);
  const cases = [];
  const add = (name, bytes) => cases.push({ key: `p-${name}`, hex: toHex(bytes), extra: [] });
  const randomSeg = (words) => Uint8Array.from({ length: words * 8 }, () => (r.rnd() < 0.6 ? 0 : r.ri(256)));
  const zeroFrame = (sizes) => frame(sizes.map((w) => new Uint8Array(w * 8)));
  const fixedPack = rng(7);
  const table = (sizes) => {
    const head = (4 + 4 * sizes.length + 7) & ~7;
    const b = new Uint8Array(head);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, sizes.length - 1, true);
    sizes.forEach((s, i) => dv.setUint32(4 + 4 * i, s, true));
    return b;
  };

  const targeted = {
    empty: [],
    "one-zero": [0x00],
    "tag-10": [0x10],
    "zero-run-past-first-word": [0x00, 0x10],
    "ff-alone": [0xff],
    "tag-missing-bytes": [0x10, 0x02],
    "ff-missing-count": [0xff, 1, 2, 3, 4, 5, 6, 7, 8],
    "ff-run-past-end": [0xff, 1, 2, 3, 4, 5, 6, 7, 8, 0x05, 1, 2, 3],
    "zero-run-into-second-message": [0x00, 0x03],
    "one-message": [0x10, 0x02, 0x10, 0x01, 0x01, 0x2a],
    "two-messages": [0x10, 0x02, 0x10, 0x01, 0x01, 0x2a, 0x10, 0x02, 0x10, 0x01, 0x01, 0x2b],
    "cut-second-message": [0x10, 0x02, 0x10, 0x01, 0x01, 0x2a, 0x10, 0x02, 0x10],
  };
  for (const [name, bytes] of Object.entries(targeted)) add(name, Uint8Array.from(bytes));
  for (const n of [1, 2, 3, 255, 256, 510, 511, 512, 513, 1024]) {
    add(`segments-${n}-empty`, packWords(zeroFrame(Array(n).fill(0)), fixedPack));
    add(`segments-${n}-first-1`, packWords(zeroFrame([1, ...Array(n - 1).fill(0)]), fixedPack));
  }
  for (const words of [255, 256, 8388607, 8388608, 8388609, 0xffffffff]) add(`table-claims-${words}`, packWords(table([words]), fixedPack));
  add("table-claims-2x4194304", packWords(table([4194304, 4194305]), fixedPack));
  add("segment-8388608-words", packWords(zeroFrame([8388608]), fixedPack));
  for (const sizes of [[0], [1], [0, 0], [0, 1], [1, 0, 2], [3, 0, 0, 1]]) {
    const f = frame(sizes.map(randomSeg));
    add(`frame-${sizes.join("-")}`, packWords(f, r));
    add(`frame-${sizes.join("-")}-cut`, packWords(f, r).subarray(0, -1));
    add(`frame-${sizes.join("-")}-trailing`, Uint8Array.from([...packWords(f, r), 0x00]));
  }

  const seeds = [];
  for (let i = 0; i < 40; i++) {
    const n = r.rnd() < 0.2 ? 1 + r.ri(12) : 1 + r.ri(4);
    const sizes = Array.from({ length: n }, () => r.ri(7));
    const f = frame(sizes.map(randomSeg));
    seeds.push(packWords(f, r));
    if (r.rnd() < 0.2) seeds.push(Uint8Array.from([...packWords(f, r), ...packWords(f, r)]));
  }
  const mutate = (x) => {
    const b = Array.from(x);
    const k = 1 + r.ri(4);
    for (let i = 0; i < k; i++) {
      const op = r.ri(6);
      const at = r.ri(Math.max(1, b.length));
      if (op === 0 && b.length) b[at] = r.ri(256);
      else if (op === 1 && b.length) b[at] ^= 1 << r.ri(8);
      else if (op === 2) b.splice(at, 0, r.pick([0x00, 0xff, r.ri(256)]));
      else if (op === 3 && b.length) b.splice(at, 1 + r.ri(3));
      else if (op === 4) b.length = r.ri(b.length + 1);
      else b.push(...Array.from({ length: 1 + r.ri(12) }, () => r.ri(256)));
    }
    return Uint8Array.from(b);
  };
  for (let i = 0; i < count; i++) {
    const bytes =
      r.rnd() < 0.1 ? Uint8Array.from({ length: r.ri(40) }, () => r.ri(256)) : r.rnd() < 0.1 ? r.pick(seeds) : mutate(r.pick(seeds));
    add(`r${i}`, bytes);
  }
  return cases;
}

function packedLibrary(lib, key, bytes, emit) {
  const segsOf = (m) => `ok n=${m.segments.length} ${m.segments.map(sized).join(" ")}`;
  if (typeof lib.readPackedMessage === "function" && typeof lib.readPackedFrame === "function") {
    try {
      const { end } = lib.readPackedFrame(bytes);
      const m = lib.readPackedMessage(bytes);
      emit(key, segsOf(m));
      emit(`${key}#end`, String(end));
    } catch (e) {
      emit(key, "err", e?.message);
    }
  }
  try {
    emit(`${key}#unpack`, segsOf(lib.Message.fromFlat(lib.unpack(bytes))));
  } catch (e) {
    emit(`${key}#unpack`, "err", e?.message);
  }
}

// The C++ reader is compared with readPackedMessage and readPackedFrame. A
// runtime without them is compared through unpack then Message.fromFlat.
// unpack also decodes input that PackedMessageReader rejects, so its result
// is compared only for streams C++ reads to the last byte.
// unpack refuses to expand past MAX_UNPACKED_WORDS (8 Mi words) by default,
// so frames larger than that are left out of the unpack comparison.
function comparePacked(c, cpp, ts) {
  const out = [];
  const main = cpp.get(c.key);
  const hasReader = ts.has(c.key);
  out.push([c.key, main, hasReader ? ts.get(c.key) : ts.get(`${c.key}#unpack`)]);
  if (!main?.result.startsWith("ok")) return out;
  if (hasReader) out.push([`${c.key}#end`, cpp.get(`${c.key}#end`), ts.get(`${c.key}#end`)]);
  const [, n, ...segs] = main.result.split(" ");
  const words = segs.reduce((a, s) => a + Number(s.split(":")[0]), Math.floor(Number(n.slice(2)) / 2) + 1);
  if (cpp.get(`${c.key}#end`)?.result === String(c.hex.length / 2) && words <= DEFAULT_LIMIT)
    out.push([`${c.key}#unpack`, main, ts.get(`${c.key}#unpack`)]);
  return out;
}

// ---------------------------------------------------------------------------
// canon family.

const DEFAULT_LIMIT = 8 * 1024 * 1024;
const structPtr = (off, dw, pw) => (BigInt((off << 2) >>> 0)) | (BigInt(dw) << 32n) | (BigInt(pw) << 48n);
const listPtr = (off, es, count) => BigInt((((off << 2) | 1) >>> 0)) | ((BigInt(count) * 8n + BigInt(es)) << 32n);
const farPtr = (off, seg) => BigInt((((off << 3) | 2) >>> 0)) | (BigInt(seg) << 32n);

function genCanon(seed, count) {
  const r = rng(seed);
  const cases = [];
  const MAX_WORDS = 1 << 15;

  function build(limit) {
    const segs = [[]];
    const objects = [];
    const alloc = (s, n) => {
      const at = segs[s].length;
      for (let i = 0; i < n; i++) segs[s].push(0n);
      return at;
    };
    const room = () => segs.reduce((a, s) => a + s.length, 0) < MAX_WORDS;
    const counts = () =>
      r.pick([0, 1, 2, 7, 255, 4096, limit - 1, limit, limit + 1, 2 * limit, 1 << 20, (1 << 29) - 1, r.ri(1 << 29)]);
    const randomWord = () => (r.rnd() < 0.5 ? 0n : BigInt(r.ri(2 ** 32)) | (BigInt(r.ri(2 ** 32)) << 32n));

    // Writes a pointer at word `slot` of segment `s` and the object it names.
    function ptr(s, slot, depth) {
      if (!room()) return;
      const roll = r.rnd();
      const target = (n) => alloc(s, n);
      const at = (t) => t - (slot + 1);
      const remember = (t, word) => objects.push({ s, t, high: word >> 32n, low: word & 3n });
      if (roll < 0.08 || depth > 6) return;
      const same = objects.filter((x) => x.s === s);
      if (roll < 0.16 && same.length) {
        const o = r.pick(same);
        segs[s][slot] = (o.high << 32n) | BigInt((((at(o.t) << 2) | Number(o.low)) >>> 0));
        return;
      }
      if (roll < 0.22 && s === 0) {
        if (segs.length === 1) segs.push([]);
        const pad = alloc(1, 1);
        segs[0][slot] = farPtr(pad, 1);
        ptr(1, pad, depth);
        return;
      }
      if (roll < 0.45) {
        const dw = r.ri(3);
        const pw = r.ri(3);
        const t = target(dw + pw);
        for (let i = 0; i < dw; i++) segs[s][t + i] = randomWord();
        segs[s][slot] = structPtr(at(t), dw, pw);
        remember(t, segs[s][slot]);
        for (let i = 0; i < pw; i++) ptr(s, t + dw + i, depth + 1);
        return;
      }
      if (roll < 0.55) {
        const t = target(0);
        segs[s][slot] = listPtr(at(t), 0, counts());
        return;
      }
      if (roll < 0.65) {
        const t = target(1);
        const n = counts();
        segs[s][t] = structPtr(n, 0, 0);
        segs[s][slot] = listPtr(at(t), 7, 0);
        remember(t, segs[s][slot]);
        return;
      }
      if (roll < 0.75) {
        const dw = r.ri(2);
        const pw = r.ri(3);
        const n = r.ri(6);
        const t = target(1 + n * (dw + pw));
        segs[s][t] = structPtr(n, dw, pw);
        segs[s][slot] = listPtr(at(t), 7, n * (dw + pw));
        remember(t, segs[s][slot]);
        for (let e = 0; e < n; e++) {
          const base = t + 1 + e * (dw + pw);
          for (let i = 0; i < dw; i++) segs[s][base + i] = randomWord();
          for (let i = 0; i < pw; i++) ptr(s, base + dw + i, depth + 1);
        }
        return;
      }
      if (roll < 0.9) {
        const es = 1 + r.ri(5);
        const bits = [0, 1, 8, 16, 32, 64][es];
        const n = r.ri(40);
        const words = Math.ceil((n * bits) / 64);
        const t = target(words);
        for (let i = 0; i < words; i++) segs[s][t + i] = randomWord();
        segs[s][slot] = listPtr(at(t), es, n);
        remember(t, segs[s][slot]);
        return;
      }
      const n = r.ri(6);
      const t = target(n);
      segs[s][slot] = listPtr(at(t), 6, n);
      remember(t, segs[s][slot]);
      for (let i = 0; i < n; i++) ptr(s, t + i, depth + 1);
    }

    const pattern = r.ri(10);
    alloc(0, 1);
    if (pattern === 0) {
      // A pointer list whose entries all name one data list.
      const listWords = r.pick([1, 8, 64, 512]);
      const factor = r.pick([0.5, 0.99, 1, 1.01, 2]);
      const p = Math.max(1, Math.min(MAX_WORDS - listWords - 8, Math.round((limit * factor) / listWords)));
      segs[0][0] = structPtr(0, 0, 1);
      alloc(0, 1);
      const pl = alloc(0, p);
      segs[0][1] = listPtr(pl - 2, 6, p);
      const data = alloc(0, listWords);
      for (let i = 0; i < listWords; i++) segs[0][data + i] = randomWord();
      for (let i = 0; i < p; i++) segs[0][pl + i] = listPtr(data - (pl + i + 1), 5, listWords);
    } else if (pattern === 1) {
      // A chain of structs around the nesting limit of 64.
      const depth = 58 + r.ri(12);
      let slot = 0;
      for (let d = 0; d < depth; d++) {
        const t = alloc(0, 2);
        segs[0][t] = randomWord();
        segs[0][slot] = structPtr(t - (slot + 1), 1, 1);
        slot = t + 1;
      }
    } else if (pattern === 2) {
      ptr(0, 0, 0);
    } else {
      const dw = r.ri(3);
      const pw = 1 + r.ri(4);
      const t = alloc(0, dw + pw);
      for (let i = 0; i < dw; i++) segs[0][t + i] = randomWord();
      segs[0][0] = structPtr(t - 1, dw, pw);
      objects.push({ s: 0, t, high: segs[0][0] >> 32n, low: 0n });
      for (let i = 0; i < pw; i++) ptr(0, t + dw + i, 1);
    }
    const bytes = frame(
      segs.map((s) => {
        const b = new Uint8Array(s.length * 8);
        const dv = new DataView(b.buffer);
        s.forEach((w, i) => dv.setBigUint64(i * 8, w, true));
        return b;
      }),
    );
    if (r.rnd() < 0.3) {
      const k = 1 + r.ri(3);
      for (let i = 0; i < k; i++) bytes[r.ri(bytes.length)] = r.rnd() < 0.5 ? r.ri(256) : 0;
    }
    return bytes;
  }

  for (let i = 0; i < count; i++) {
    const limit = r.pick([0, 0, 0, 0, 64, 1024, 4096, 65536]);
    cases.push({ key: `c-r${i}`, hex: toHex(build(limit || DEFAULT_LIMIT)), extra: [String(limit)] });
  }
  return cases;
}

function canonLibrary(lib, key, bytes, extra, emit) {
  const limit = Number(extra[0]);
  const opts = limit ? { traversalWords: limit } : undefined;
  try {
    emit(`${key}#canon`, `ok ${sized(lib.canonicalize(lib.Message.fromFlat(bytes, opts)))}`);
  } catch (e) {
    emit(`${key}#canon`, "err", e?.message);
  }
  try {
    emit(`${key}#iscanon`, String(lib.isCanonical(lib.Message.fromFlat(bytes, opts))));
  } catch (e) {
    emit(`${key}#iscanon`, "err", e?.message);
  }
}

function compareCanon(c, cpp, ts) {
  return ["#canon", "#iscanon"].map((sub) => [c.key + sub, cpp.get(c.key + sub), ts.get(c.key + sub)]);
}

// ---------------------------------------------------------------------------
// Library side: runs in a child process so that a slow case ends the family
// at FUZZ_TS_TIMEOUT_MS. Reads the oracle input and writes results in the
// oracle format, one line at a time.

async function librarySide(family, casesPath) {
  const lib = await import(pathToFileURL(DIST).href);
  const emit = (key, result, note = "") => process.stdout.write(`${key}\t${result}\t${clean(note ?? "")}\n`);
  for (const line of readFileSync(casesPath, "utf8").split("\n")) {
    if (!line) continue;
    const [key, hex, ...extra] = line.split("\t");
    const bytes = fromHex(hex);
    if (family === "packed") packedLibrary(lib, key, bytes, emit);
    else canonLibrary(lib, key, bytes, extra, emit);
  }
}

function parseResults(text) {
  const m = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [key, result, note = ""] = line.split("\t");
    m.set(key, { result, note });
  }
  return m;
}

function runLibraryFamily(name, cases, compare, ctx) {
  const dir = join(ctx.out, name);
  mkdirSync(dir, { recursive: true });
  const casesPath = join(dir, "cases.tsv");
  const input = cases.map((c) => [c.key, c.hex, ...c.extra].join("\t")).join("\n") + "\n";
  writeFileSync(casesPath, input);
  const o = spawnSync(ctx.oracle, [name], { input, maxBuffer: 1 << 30 });
  if (o.status !== 0) throw new Error(`oracle ${name} failed: status ${o.status} signal ${o.signal} ${o.stderr}`);
  const cpp = parseResults(o.stdout.toString());
  const t = spawnSync(process.execPath, [SELF, "--library", name, casesPath], {
    maxBuffer: 1 << 30,
    timeout: ctx.tsTimeout,
    env: { ...env, FUZZ_RUNTIME: RUNTIME },
  });
  const ts = parseResults(t.stdout.toString());
  const res = { name, total: 0, match: 0, excluded: 0, mismatches: [], failure: null, cpp };
  if (t.status !== 0) {
    const done = cases.findIndex((c) => !(ts.has(c.key) || ts.has(`${c.key}#unpack`) || ts.has(`${c.key}#canon`)));
    const at = done < 0 ? "" : `; first case without a result: ${cases[done].key} (${cases[done].hex.slice(0, 120)})`;
    res.failure =
      t.error?.code === "ETIMEDOUT" || t.signal
        ? `capnp-ts side did not finish within ${ctx.tsTimeout} ms${at}`
        : `capnp-ts side exited with status ${t.status}: ${t.stderr.toString().slice(0, 600)}${at}`;
  }
  for (const c of cases) {
    for (const [key, a, b] of compare(c, cpp, ts)) {
      if (!b && res.failure) continue;
      res.total++;
      if (a?.result === "harness-error") {
        res.failure ??= `oracle could not run ${key}: ${a.note}`;
        continue;
      }
      if (a && b && a.result === b.result) {
        res.match++;
        continue;
      }
      res.mismatches.push({ key, input: c.hex, extra: c.extra, cpp: a, ts: b });
    }
  }
  return res;
}

// ---------------------------------------------------------------------------
// cli family.

const UP = (schema) => [schema, "Root"];

function genRootText(r, depth) {
  const ints = {
    i8: [-128, 127, -1, 0, 1],
    i16: [-32768, 32767, -1],
    i32: [-2147483648, 2147483647, -1],
    i64: ["-9223372036854775808", "9223372036854775807", "-1", "4294967296"],
    u8: [0, 255, 128],
    u16: [0, 65535],
    u32: [0, 4294967295, 2147483648],
    u64: ["0", "18446744073709551615", "9223372036854775808"],
  };
  const floats = ["0", "-0", "1.5", "-1e-45", "3.4028235e38", "1e-7", "123456789", "inf", "-inf", "nan", "0.1", "1e21"];
  const f64only = ["5e-324", "1.7976931348623157e308", "2.2250738585072014e-308"];
  const texts = ['""', '"a"', '"tab\\there"', '"\\x01\\x02"', '"\\xff\\xfe"', '"é😀"', '"quote\\"q"', '"back\\\\"', '"\\u2028"', '"\\n\\r"', '"\\x7f\\x1b"', '"\\x00"'];
  const blobs = ['0x""', '0x"00ff"', '"bytes"', '0x"deadbeef00"', '"\\x00\\xff"'];
  const kinds = ["zero", "one", "two", "three"];
  const scalar = (f) => {
    if (ints[f]) return r.rnd() < 0.5 ? String(r.pick(ints[f])) : String(r.ri(100) - (f.startsWith("u") ? 0 : 50));
    if (f === "f32") return r.pick(floats);
    if (f === "f64") return r.pick([...floats, ...f64only]);
    if (f === "boolField") return r.pick(["true", "false"]);
    if (f === "text") return r.pick(texts);
    if (f === "data") return r.pick(blobs);
    if (f === "kind") return r.pick(kinds);
    return "void";
  };
  const listOf = (gen, max = 4) => `[${Array.from({ length: r.ri(max + 1) }, gen).join(", ")}]`;
  const parts = [];
  for (const f of ["voidField", "boolField", "i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64", "f32", "f64", "text", "kind"])
    if (r.rnd() < 0.5) parts.push(`${f} = ${scalar(f)}`);
  // Some messages pass the 1024-word first segment of a C++ MallocMessageBuilder.
  if (depth === 0 && r.rnd() < 0.15) {
    const n = 6000 + r.ri(14000);
    const zeros = r.rnd() < 0.5;
    parts.push(`data = 0x"${Array.from({ length: n }, () => (zeros && r.rnd() < 0.7 ? "00" : r.ri(256).toString(16).padStart(2, "0"))).join("")}"`);
  } else if (r.rnd() < 0.5) parts.push(`data = ${scalar("data")}`);
  if (depth < 3 && r.rnd() < 0.3) parts.push(`child = ${genRootText(r, depth + 1)}`);
  const lists = {
    voids: () => "void",
    bools: () => r.pick(["true", "false"]),
    i8s: () => scalar("i8"),
    i16s: () => scalar("i16"),
    i32s: () => scalar("i32"),
    i64s: () => scalar("i64"),
    u8s: () => scalar("u8"),
    u16s: () => scalar("u16"),
    u32s: () => scalar("u32"),
    u64s: () => scalar("u64"),
    f32s: () => scalar("f32"),
    f64s: () => scalar("f64"),
    texts: () => scalar("text"),
    blobs: () => scalar("data"),
    kinds: () => scalar("kind"),
    nested: () => listOf(() => scalar("i32"), 3),
  };
  for (const [f, g] of Object.entries(lists)) if (r.rnd() < 0.25) parts.push(`${f} = ${listOf(g, f === "bools" ? 70 : 4)}`);
  if (depth < 2 && r.rnd() < 0.25) parts.push(`children = ${listOf(() => genRootText(r, depth + 1), 3)}`);
  const unionMembers = [
    () => "none = void",
    () => `num = ${scalar("i32")}`,
    () => `name = ${scalar("text")}`,
    () => (depth < 2 ? `item = ${genRootText(r, depth + 1)}` : "none = void"),
  ];
  if (r.rnd() < 0.5) parts.push(`choice = (${r.pick(unionMembers)()})`);
  if (r.rnd() < 0.03) parts.push(`choice = (${unionMembers[1]()}, ${unionMembers[2]()})`);
  if (r.rnd() < 0.4) parts.push(`grp = (a = ${scalar("u16")}${r.rnd() < 0.5 ? `, b = ${scalar("text")}` : ""})`);
  for (const f of ["i32Default", "textDefault", "f64Default", "kindDefault"])
    if (r.rnd() < 0.15) parts.push(`${f} = ${scalar({ i32Default: "i32", textDefault: "text", f64Default: "f64", kindDefault: "kind" }[f])}`);
  if (r.rnd() < 0.02) parts.push("noSuchField = 1");
  return `(${parts.join(", ")})`;
}

function genCli(seed, ctx, packedAccepted, canonAccepted) {
  const r = rng(seed);
  const schema = join(HERE, "fuzz.capnp");
  const cases = [];
  const add = (name, args, stdin) => cases.push({ key: `cli-${name}`, args, stdin: Buffer.from(stdin) });
  const cpp = (args, input) => execFileSync(ctx.capnp, args, { input, stdio: ["pipe", "pipe", "ignore"], maxBuffer: 1 << 28 });

  for (let i = 0; i < ctx.cliMsgs; i++) {
    const text = genRootText(r, 0);
    let bin, seg, json, packed, flat, flatPacked;
    try {
      bin = cpp(["convert", "text:binary", ...UP(schema)], text);
      seg = cpp(["convert", "text:binary", "--segment-size=3", ...UP(schema)], text);
      json = cpp(["convert", "binary:json", ...UP(schema)], bin);
      packed = cpp(["convert", "binary:packed"], seg);
      flat = cpp(["convert", "binary:flat"], bin);
      flatPacked = cpp(["convert", "binary:flat-packed"], bin);
    } catch {
      add(`m${i}-text-rejected`, ["convert", "text:binary", ...UP(schema)], text);
      continue;
    }
    add(`m${i}-text:binary`, ["convert", "text:binary", ...UP(schema)], text);
    add(`m${i}-text:binary-seg3`, ["convert", "text:binary", "--segment-size=3", ...UP(schema)], text);
    add(`m${i}-encode-packed`, ["encode", "--packed", ...UP(schema)], text);
    add(`m${i}-binary:text`, ["convert", "binary:text", ...UP(schema)], bin);
    add(`m${i}-binary:text-short-seg3`, ["convert", "binary:text", "--short", ...UP(schema)], seg);
    add(`m${i}-binary:json-seg3`, ["convert", "binary:json", ...UP(schema)], seg);
    add(`m${i}-binary:json-short`, ["convert", "binary:json", "--short", ...UP(schema)], bin);
    add(`m${i}-json:binary`, ["convert", "json:binary", ...UP(schema)], json);
    add(`m${i}-packed:text`, ["convert", "packed:text", ...UP(schema)], packed);
    add(`m${i}-flat:json`, ["convert", "flat:json", ...UP(schema)], flat);
    add(`m${i}-binary:canonical-seg3`, ["convert", "binary:canonical"], seg);
    add(`m${i}-binary:packed-seg3`, ["convert", "binary:packed"], seg);
    add(`m${i}-binary:packed`, ["convert", "binary:packed"], bin);
    add(`m${i}-binary:flat-packed`, ["convert", "binary:flat-packed"], bin);
    add(`m${i}-flat-packed:binary`, ["convert", "flat-packed:binary"], flatPacked);
    // The first word of flat-packed input is the root pointer; zero runs may
    // pass what a segment table with that word would call a segment end.
    add(`m${i}-flat-packed:text-repacked`, ["convert", "flat-packed:text", ...UP(schema)], packWords(flat, r));
  }

  // Packed streams PackedMessageReader reads to the last byte, one after
  // another. The C++ CLI does not stop after some packed framing errors, so
  // other streams are left out. Without FUZZ_CLI_MALFORMED each message is one
  // C++ reads; with it, messages C++ rejects and cut streams are added.
  const streams = [...packedAccepted, ...canonAccepted.filter((b) => b.length < 2048).map((b) => Buffer.from(packWords(b, r)))];
  if (streams.length)
    for (let i = 0; i < ctx.cliPacked; i++) {
      const parts = Array.from({ length: 1 + r.ri(3) }, () => r.pick(streams));
      let bytes = Buffer.concat(parts);
      if (r.rnd() < 0.3 && ctx.cliMalformed) {
        const tail = r.pick(streams);
        if (tail.length > 1) bytes = Buffer.concat([bytes, tail.subarray(0, 1 + r.ri(tail.length - 1))]);
      }
      add(`packed${i}`, ["convert", "--quiet", "packed:binary"], bytes);
    }

  // Messages that C++ canonicalizes within the default limits, through the
  // CLI, which lifts the limits.
  for (let i = 0; i < Math.min(ctx.cliCanon, canonAccepted.length); i++) {
    const bytes = canonAccepted[i];
    add(`canon${i}-binary:canonical`, ["convert", "binary:canonical"], bytes);
    if (i % 2 === 0) add(`canon${i}-binary:packed`, ["convert", "binary:packed"], bytes);
  }
  return cases;
}

function runProcess(cmd, args, stdin, timeout) {
  return new Promise((done) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let outLen = 0;
    let err = "";
    let overflow = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
    }, timeout);
    p.stdout.on("data", (d) => {
      outLen += d.length;
      if (outLen > 1 << 26) {
        overflow = true;
        p.kill("SIGKILL");
      } else out.push(d);
    });
    p.stderr.on("data", (d) => {
      if (err.length < 4096) err += d.toString("utf8");
    });
    p.stdin.on("error", () => {});
    p.stdin.end(stdin);
    p.on("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, timedOut, overflow, out: Buffer.concat(out), err });
    });
  });
}

async function runCliFamily(cases, ctx) {
  const res = { name: "cli", total: 0, match: 0, excluded: 0, mismatches: [], failure: null };
  const cli = join(RUNTIME, "bin/capnp-ts.mjs");
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const c = cases[next++];
      const a = await runProcess(ctx.capnp, c.args, c.stdin, ctx.cliTimeout);
      if (a.timedOut || a.overflow || a.signal) {
        res.excluded++;
        continue;
      }
      const b = await runProcess(process.execPath, [cli, ...c.args], c.stdin, ctx.cliTimeout);
      res.total++;
      const same = a.status === 0 ? b.status === 0 : b.status !== 0 && !b.signal && !b.timedOut;
      if (same && Buffer.compare(a.out, b.out) === 0) {
        res.match++;
        continue;
      }
      const show = (x) => ({
        result: x.timedOut ? "timeout" : `status ${x.status ?? x.signal}, ${x.out.length} bytes out`,
        note: x.err.split("\n").find((l) => l.trim()) ?? "",
        out: x.out,
      });
      let at = 0;
      while (at < a.out.length && at < b.out.length && a.out[at] === b.out[at]) at++;
      res.mismatches.push({ key: c.key, args: c.args, stdin: c.stdin, cpp: show(a), ts: show(b), firstDiff: at });
    }
  };
  await Promise.all(Array.from({ length: ctx.jobs }, worker));
  return res;
}

// ---------------------------------------------------------------------------

function report(res, ctx, seconds) {
  const extra = res.excluded ? `, ${res.excluded} left out (the C++ CLI did not finish)` : "";
  console.log(`${res.name}: ${res.total} cases, ${res.match} match${extra} (${seconds.toFixed(1)} s)`);
  if (res.failure) console.log(`  FAIL ${res.failure}`);
  if (!res.mismatches.length) return;
  const dir = join(ctx.out, "mismatch", res.name);
  mkdirSync(dir, { recursive: true });
  res.mismatches.forEach((m, i) => {
    const base = join(dir, m.key.replace(/[^\w.#-]+/g, "_"));
    if (m.stdin) {
      writeFileSync(`${base}.in`, m.stdin);
      writeFileSync(`${base}.cpp.out`, m.cpp.out);
      writeFileSync(`${base}.ts.out`, m.ts.out);
      writeFileSync(`${base}.args`, `${m.args.join(" ")}\n`);
    } else {
      writeFileSync(`${base}.hex`, `${m.input}\t${m.extra.join("\t")}\n`);
    }
    if (i < 10) {
      const input = m.stdin ? m.args.join(" ") : `${m.input.slice(0, 160)}${m.extra.length ? ` limit ${m.extra[0]}` : ""}`;
      console.log(`  DIFF ${m.key}: ${input}`);
      console.log(`    cpp: ${m.cpp?.result ?? "missing"} ${m.cpp?.note ? `(${clean(m.cpp.note).slice(0, 160)})` : ""}`);
      console.log(`    ts:  ${m.ts?.result ?? "missing"} ${m.ts?.note ? `(${clean(m.ts.note).slice(0, 160)})` : ""}`);
      if (m.stdin) console.log(`    stdout differs from byte ${m.firstDiff}`);
    }
  });
  if (res.mismatches.length > 10) console.log(`  ... ${res.mismatches.length - 10} more`);
  console.log(`  inputs in ${dir}`);
}

async function main() {
  if (!env.FUZZ_ORACLE) throw new Error("FUZZ_ORACLE is not set; run scripts/diff-fuzz.sh");
  const ctx = {
    oracle: env.FUZZ_ORACLE,
    capnp: env.CAPNP || "capnp",
    out: resolve(env.FUZZ_OUT || join(ROOT, "build-fuzz")),
    seed: num("FUZZ_SEED", 1),
    packed: num("FUZZ_PACKED", 10000),
    canon: num("FUZZ_CANON", 3000),
    cliMsgs: num("FUZZ_CLI_MSGS", 60),
    cliPacked: num("FUZZ_CLI_PACKED", 60),
    cliCanon: num("FUZZ_CLI_CANON", 60),
    cliMalformed: num("FUZZ_CLI_MALFORMED", 0) > 0,
    jobs: Math.max(1, num("FUZZ_JOBS", availableParallelism())),
    tsTimeout: num("FUZZ_TS_TIMEOUT_MS", 120000),
    cliTimeout: num("FUZZ_CLI_TIMEOUT_MS", 10000),
  };
  const only = new RegExp(env.FUZZ_ONLY || ".");
  rmSync(join(ctx.out, "mismatch"), { recursive: true, force: true });
  mkdirSync(ctx.out, { recursive: true });
  const version = execFileSync(ctx.capnp, ["--version"]).toString().trim();
  console.log(`diff-fuzz: seed ${ctx.seed}, ${version}, runtime ${RUNTIME}`);

  const results = [];
  const timed = async (name, fn) => {
    const t0 = performance.now();
    const res = await fn();
    if (only.test(name)) {
      report(res, ctx, (performance.now() - t0) / 1000);
      results.push(res);
    }
    return res;
  };
  // Each family draws from its own seed, so a count changes only its family.
  // The cli family takes inputs that C++ reads from the other two.
  const famSeed = (k) => (Math.imul(ctx.seed, 0x9e3779b1) + k * 0x85ebca6b) >>> 0;
  let packedAccepted = [];
  let canonAccepted = [];
  if (only.test("packed") || only.test("cli")) {
    const cases = genPacked(famSeed(1), ctx.packed);
    const { cpp } = await timed("packed", () => runLibraryFamily("packed", cases, comparePacked, ctx));
    packedAccepted = cases
      .filter(
        (c) =>
          c.hex.length < 4096 &&
          cpp.get(`${c.key}#end`)?.result === String(c.hex.length / 2) &&
          (ctx.cliMalformed || cpp.get(`${c.key}#valid`)?.result === "yes"),
      )
      .map((c) => Buffer.from(c.hex, "hex"));
  }
  if (only.test("canon") || only.test("cli")) {
    const cases = genCanon(famSeed(2), ctx.canon);
    const { cpp } = await timed("canon", () => runLibraryFamily("canon", cases, compareCanon, ctx));
    canonAccepted = cases
      .filter(
        (c) =>
          c.extra[0] === "0" &&
          c.hex.length < 65536 &&
          cpp.get(`${c.key}#canon`)?.result.startsWith("ok") &&
          (ctx.cliMalformed || cpp.get(`${c.key}#valid`)?.result === "yes"),
      )
      .map((c) => Buffer.from(c.hex, "hex"));
  }
  if (only.test("cli")) {
    const cases = genCli(famSeed(3), ctx, packedAccepted, canonAccepted);
    await timed("cli", () => runCliFamily(cases, ctx));
  }
  const bad = results.filter((r) => r.failure || r.mismatches.length || r.total === 0);
  console.log(bad.length ? `diff-fuzz: FAIL (${bad.map((r) => r.name).join(", ")})` : "diff-fuzz: all cases match");
  process.exitCode = bad.length ? 1 : 0;
}

if (process.argv[2] === "--library") await librarySide(process.argv[3], process.argv[4]);
else await main();
