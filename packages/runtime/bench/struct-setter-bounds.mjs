/**
 * Paired wall time for struct data setters and getters.
 *
 * One process imports base 90e3527b and the working tree, warms both, then
 * alternates samples so the JIT is warm for each median. VmHWM is process
 * wide, so each HWM sample is a fresh process with one implementation.
 *
 *   bun packages/runtime/bench/struct-setter-bounds.mjs
 *   bun --smol packages/runtime/bench/struct-setter-bounds.mjs --paired
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const N = 5_000_000;
const LIST_N = 100_000;
const SAMPLES = 9;
const WARMUP = 3;
const BASE_SHA = "90e3527b1f1d56f54ab95e4f90ca72d5c614c1ce";
const OPS = ["setU8", "setU16", "setBool", "setU32", "dropU32", "getU32", "composite"];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..");
const baseDir = join(tmpdir(), "capnp-ts-base-" + BASE_SHA.slice(0, 12));

function ensureBase() {
  const marker = join(baseDir, "packages", "runtime", "src", "builder.ts");
  if (existsSync(marker)) return;
  mkdirSync(baseDir, { recursive: true });
  const tarPath = join(baseDir, "base.tar");
  const extracted = spawnSync("git", ["archive", "--output=" + tarPath, BASE_SHA], { cwd: repo });
  if (extracted.status !== 0) {
    throw new Error("git archive of the base revision failed");
  }
  const unpacked = spawnSync("tar", ["-x", "-f", tarPath, "-C", baseDir]);
  if (unpacked.status !== 0) throw new Error("unpack of the base revision failed");
}

function vmHwmKb() {
  const status = readFileSync("/proc/self/status", "utf8");
  const line = status.split("\n").find((row) => row.startsWith("VmHWM:"));
  return line ? Number(line.split(/\s+/)[1]) : -1;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1];
}

async function loadImpl(root) {
  const builder = await import(pathToFileURL(join(root, "packages/runtime/src/builder.ts")).href);
  const message = await import(pathToFileURL(join(root, "packages/runtime/src/message.ts")).href);
  return { MessageBuilder: builder.MessageBuilder, Message: message.Message };
}

function timeCall(fn) {
  const t0 = Bun.nanoseconds();
  const sink = fn();
  return { ms: (Bun.nanoseconds() - t0) / 1e6, sink };
}

function recordPair(op, baseFn, tipFn, out) {
  for (let i = 0; i < WARMUP; i++) {
    baseFn();
    tipFn();
  }
  const baseMs = [];
  const tipMs = [];
  let baseSink = 0;
  let tipSink = 0;
  for (let i = 0; i < SAMPLES; i++) {
    const baseFirst = i % 2 === 0;
    const sampleA = timeCall(baseFirst ? baseFn : tipFn);
    const sampleB = timeCall(baseFirst ? tipFn : baseFn);
    if (baseFirst) {
      baseMs.push(sampleA.ms);
      tipMs.push(sampleB.ms);
      baseSink = sampleA.sink;
      tipSink = sampleB.sink;
    } else {
      tipMs.push(sampleA.ms);
      baseMs.push(sampleB.ms);
      tipSink = sampleA.sink;
      baseSink = sampleB.sink;
    }
  }
  out[op] = {
    baseMs: median(baseMs),
    tipMs: median(tipMs),
    baseMin: Math.min(...baseMs),
    baseMax: Math.max(...baseMs),
    tipMin: Math.min(...tipMs),
    tipMax: Math.max(...tipMs),
    baseSink,
    tipSink,
  };
  console.error(op, "base", out[op].baseMs.toFixed(3), "tip", out[op].tipMs.toFixed(3), "sink", baseSink, tipSink);
}

// Each tree has its own function. A single shared function receives both
// classes, and both loops slow down together.
async function paired() {
  ensureBase();
  const baseImpl = await loadImpl(baseDir);
  const tipImpl = await loadImpl(repo);
  const BaseBuilder = baseImpl.MessageBuilder;
  const BaseMessage = baseImpl.Message;
  const TipBuilder = tipImpl.MessageBuilder;
  const TipMessage = tipImpl.Message;
  const out = {};

  function baseSetU8() {
    const built = new BaseBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU8(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function tipSetU8() {
    const built = new TipBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU8(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function baseSetU16() {
    const built = new BaseBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU16(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function tipSetU16() {
    const built = new TipBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU16(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function baseSetBool() {
    const built = new BaseBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setBool(0, (i & 1) === 0);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function tipSetBool() {
    const built = new TipBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setBool(0, (i & 1) === 0);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function baseSetU32() {
    const built = new BaseBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU32(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function tipSetU32() {
    const built = new TipBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU32(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function baseDropU32() {
    const built = new BaseBuilder();
    const root = built.initRoot(1, 1);
    // Byte 16 is inside the live segment and outside the one-word data section.
    built.allocWords(4);
    for (let i = 0; i < N; i++) root.setU32(16, i);
    return built.segBytes(root.seg)[root.word * 8 + 16] ?? 0;
  }
  function tipDropU32() {
    const built = new TipBuilder();
    const root = built.initRoot(1, 1);
    built.allocWords(4);
    for (let i = 0; i < N; i++) root.setU32(16, i);
    return built.segBytes(root.seg)[root.word * 8 + 16] ?? 0;
  }
  function baseGetU32() {
    const built = new BaseBuilder();
    const writer = built.initRoot(1, 1);
    writer.setU32(0, 0x01020304);
    const root = BaseMessage.fromFlat(built.toFlat()).root();
    let sink = 0;
    for (let i = 0; i < N; i++) sink = (sink + root.getU32(0)) | 0;
    return sink;
  }
  function tipGetU32() {
    const built = new TipBuilder();
    const writer = built.initRoot(1, 1);
    writer.setU32(0, 0x01020304);
    const root = TipMessage.fromFlat(built.toFlat()).root();
    let sink = 0;
    for (let i = 0; i < N; i++) sink = (sink + root.getU32(0)) | 0;
    return sink;
  }
  function baseComposite() {
    const built = new BaseBuilder();
    let el = built.initRoot(0, 1).initList(0, LIST_N, 1, 0);
    for (let i = 0; i < LIST_N; i++) {
      el.setU32(0, i);
      if (i + 1 < LIST_N) el = el.nextElement();
    }
    return el.builder.segmentWords(el.seg);
  }
  function tipComposite() {
    const built = new TipBuilder();
    let el = built.initRoot(0, 1).initList(0, LIST_N, 1, 0);
    for (let i = 0; i < LIST_N; i++) {
      el.setU32(0, i);
      if (i + 1 < LIST_N) el = el.nextElement();
    }
    return el.builder.segmentWords(el.seg);
  }

  recordPair("setU8", baseSetU8, tipSetU8, out);
  recordPair("setU16", baseSetU16, tipSetU16, out);
  recordPair("setBool", baseSetBool, tipSetBool, out);
  recordPair("setU32", baseSetU32, tipSetU32, out);
  recordPair("dropU32", baseDropU32, tipDropU32, out);
  recordPair("getU32", baseGetU32, tipGetU32, out);
  recordPair("composite", baseComposite, tipComposite, out);
  console.log(JSON.stringify({ kind: "paired", out }));
}

async function worker(implName, op) {
  ensureBase();
  const impl = await loadImpl(implName === "base" ? baseDir : repo);
  const MessageBuilder = impl.MessageBuilder;
  const Message = impl.Message;
  function setU8() {
    const built = new MessageBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU8(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function setU16() {
    const built = new MessageBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU16(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function setBool() {
    const built = new MessageBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setBool(0, (i & 1) === 0);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function setU32() {
    const built = new MessageBuilder();
    const root = built.initRoot(1, 1);
    for (let i = 0; i < N; i++) root.setU32(0, i);
    return built.segBytes(root.seg)[root.word * 8] ?? 0;
  }
  function dropU32() {
    const built = new MessageBuilder();
    const root = built.initRoot(1, 1);
    built.allocWords(4);
    for (let i = 0; i < N; i++) root.setU32(16, i);
    return built.segBytes(root.seg)[root.word * 8 + 16] ?? 0;
  }
  function getU32() {
    const built = new MessageBuilder();
    const writer = built.initRoot(1, 1);
    writer.setU32(0, 0x01020304);
    const root = Message.fromFlat(built.toFlat()).root();
    let sink = 0;
    for (let i = 0; i < N; i++) sink = (sink + root.getU32(0)) | 0;
    return sink;
  }
  function composite() {
    const built = new MessageBuilder();
    let el = built.initRoot(0, 1).initList(0, LIST_N, 1, 0);
    for (let i = 0; i < LIST_N; i++) {
      el.setU32(0, i);
      if (i + 1 < LIST_N) el = el.nextElement();
    }
    return el.builder.segmentWords(el.seg);
  }
  const fns = { setU8, setU16, setBool, setU32, dropU32, getU32, composite };
  const fn = fns[op];
  if (!fn) throw new Error("unknown op " + op);
  for (let i = 0; i < WARMUP; i++) fn();
  const sample = timeCall(fn);
  console.log(
    JSON.stringify({
      kind: "hwm",
      impl: implName,
      op,
      wallMs: sample.ms,
      vmHwmKb: vmHwmKb(),
      sink: sample.sink,
    }),
  );
}

function spawnJson(args) {
  const bun = process.execPath;
  const smol = process.argv.includes("--smol-children") ? ["--smol"] : [];
  const child = spawnSync(bun, [...smol, fileURLToPath(import.meta.url), ...args], {
    encoding: "utf8",
    cwd: repo,
  });
  if (child.status !== 0) {
    throw new Error(child.stderr || child.stdout || "bench child failed");
  }
  const line = child.stdout.trim().split("\n").pop();
  return JSON.parse(line);
}

function printTable(title, rows) {
  console.log(title);
  console.log("op         baseWall  tipWall   baseMin   tipMin   baseMax   tipMax  baseHwm  tipHwm  sink");
  for (const row of rows) {
    const cells = [
      row.op.padEnd(10),
      row.baseWall.toFixed(3).padStart(8),
      row.tipWall.toFixed(3).padStart(8),
      row.baseMin.toFixed(3).padStart(8),
      row.tipMin.toFixed(3).padStart(8),
      row.baseMax.toFixed(3).padStart(8),
      row.tipMax.toFixed(3).padStart(8),
      String(row.baseHwm).padStart(8),
      String(row.tipHwm).padStart(7),
      String(row.baseSink) + "/" + String(row.tipSink),
    ];
    console.log(cells.join("  "));
  }
}

async function drive(smolChildren) {
  const flag = smolChildren ? ["--smol-children"] : [];
  const pairedResult = spawnJson([...flag, "--paired"]);
  const rows = [];
  for (const op of OPS) {
    const baseHwm = [];
    const tipHwm = [];
    for (let i = 0; i < SAMPLES; i++) {
      baseHwm.push(spawnJson([...flag, "--worker", "base", op]).vmHwmKb);
      tipHwm.push(spawnJson([...flag, "--worker", "tip", op]).vmHwmKb);
    }
    const wall = pairedResult.out[op];
    rows.push({
      op,
      baseWall: wall.baseMs,
      tipWall: wall.tipMs,
      baseMin: wall.baseMin,
      tipMin: wall.tipMin,
      baseMax: wall.baseMax,
      tipMax: wall.tipMax,
      baseHwm: median(baseHwm),
      tipHwm: median(tipHwm),
      baseSink: wall.baseSink,
      tipSink: wall.tipSink,
    });
  }
  return rows;
}

const args = process.argv.slice(2);
if (args.includes("--paired")) {
  await paired();
} else if (args.includes("--worker")) {
  const implName = args[args.indexOf("--worker") + 1];
  const op = args[args.indexOf("--worker") + 2];
  await worker(implName, op);
} else if (args.includes("--drive-smol")) {
  const rows = await drive(true);
  printTable("smol", rows);
  console.log(JSON.stringify({ kind: "table", mode: "smol", rows }));
} else if (args.includes("--drive")) {
  const rows = await drive(false);
  printTable("default", rows);
  console.log(JSON.stringify({ kind: "table", mode: "default", rows }));
} else {
  console.log("struct setter bounds bench, median of 9, paired same-process wall, fresh-process VmHWM");
  const def = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--drive"], {
    encoding: "utf8",
    cwd: repo,
    stdio: "inherit",
  });
  if (def.status !== 0) process.exit(def.status ?? 1);
  const smol = spawnSync(process.execPath, ["--smol", fileURLToPath(import.meta.url), "--drive-smol"], {
    encoding: "utf8",
    cwd: repo,
    stdio: "inherit",
  });
  process.exit(smol.status ?? 1);
}
