/**
 * The unimplemented echo copies the message with an empty cap table, as
 * Cap'n Proto C++ 1.6.1 `setUnimplemented` does. A wire capability pointer
 * makes that copy fail, the peer is sent Abort, and the connection closes.
 * A message with no capability pointer is echoed and the connection stays up.
 *
 * Each case is also sent to a live C++ 1.6.1 two-party vat. The bytes have
 * to match.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import {
  ElemSize,
  Message as CapnpMessage,
  MessageBuilder,
  Orphan,
  wpMakeCap,
  wpMakeFar,
  wpMakeList,
  wpMakeStruct,
} from "../../runtime/src/index.ts";

import {
  Exception_Type,
  Exception_getReason,
  Exception_getType,
  Message,
  Message_which,
} from "../src/rpc.capnp.ts";
import { frameLength } from "../src/socket.ts";
import { MemoryTransportPair } from "../src/transport.ts";
import { RpcConnection, Vat } from "../src/vat.ts";

const CAP = "Message contained invalid capability pointer.";
const DEEP = "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.";

const CPP_SRC = join(import.meta.dir, "echo-vat.cpp");

function hex(frame: Uint8Array): string {
  return Buffer.from(frame).toString("hex");
}

function flatSegments(segs: bigint[][]): Uint8Array {
  const sizes = segs.map((s) => s.length);
  const tableWords = Math.floor(segs.length / 2) + 1;
  const words: bigint[] = [];
  words.push(BigInt(segs.length - 1) | (BigInt(sizes[0]!) << 32n));
  for (let i = 1; i < segs.length; i += 2) {
    let w = BigInt(sizes[i]!);
    if (i + 1 < segs.length) w |= BigInt(sizes[i + 1]!) << 32n;
    words.push(w);
  }
  while (words.length < tableWords) words.push(0n);
  const all = words.concat(segs.flat());
  const buf = new Uint8Array(all.length * 8);
  const view = new DataView(buf.buffer);
  all.forEach((w, i) => view.setBigUint64(i * 8, w, true));
  return buf;
}

function joinQuestion(questionId = 1): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  root.initStruct(0, 1, 2).setU32(0, questionId);
  return b.toFlat();
}

/** Cap-free Join whose keyPart is a byte list of `nbytes` (first 0x11, last 0x22). */
function joinKeyBytes(nbytes: number): Uint8Array {
  const b = new MessageBuilder({ firstWords: Math.ceil(nbytes / 8) + 16 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 1);
  const bytes = new Uint8Array(nbytes);
  if (nbytes > 0) {
    bytes[0] = 0x11;
    bytes[nbytes - 1] = 0x22;
  }
  join.initPrimList(1, ElemSize.Byte, nbytes, 1, bytes);
  return b.toFlat();
}

/**
 * Join, then `levels` nested 0-data/1-pointer structs, then a one-element
 * composite list whose element holds capability 0.
 */
function joinNestedCompositeCap(levels: number): Uint8Array {
  const b = new MessageBuilder({ firstWords: 256 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  let cur = root.initStruct(0, 1, 1);
  cur.setU32(0, 1);
  for (let i = 0; i < levels; i++) cur = cur.initStruct(0, 0, 1);
  const el = cur.initCompositeList(0, 1, 0, 1);
  el.adopt(0, Orphan.cap(b, 0));
  return b.toFlat();
}

function joinKeyCap(index: number): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  join.adopt(1, Orphan.cap(b, index));
  return b.toFlat();
}

function joinKeyStructCap(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const key = join.initStruct(1, 1, 1);
  key.setU32(0, 3);
  key.adopt(0, Orphan.cap(b, 0));
  return b.toFlat();
}

function joinKeySlot(slot: number, index: number): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const key = join.initStruct(1, 1, slot + 1);
  key.adopt(slot, Orphan.cap(b, index));
  return b.toFlat();
}

function joinKeyList(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const key = join.initStruct(1, 0, 1);
  const list = key.initPointerList(0, 2);
  b.adopt(list, Orphan.cap(b, 0));
  b.adopt(list.add(1), Orphan.cap(b, 1));
  return b.toFlat();
}

function joinKeyNested(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const inner = join.initStruct(1, 0, 1).initStruct(0, 0, 1);
  inner.adopt(0, Orphan.cap(b, 2));
  return b.toFlat();
}

/** keyPart is a struct, not a capability pointer. The echo keeps it. */
function joinKeyStruct(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const key = join.initStruct(1, 1, 1);
  key.setU32(0, 9);
  key.setU16(0, 1);
  return b.toFlat();
}

/** Double-far whose tag is a capability, used as keyPart. */
function joinDoubleFarCap(): Uint8Array {
  return flatSegments([
    [
      wpMakeStruct(0, 1, 1),
      12n,
      wpMakeStruct(0, 1, 2),
      7n,
      0n,
      wpMakeFar(true, 0, 1),
    ],
    [wpMakeFar(false, 0, 2), wpMakeCap(0)],
    [0n],
  ]);
}

function kindBody(which: number, cap: boolean): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, which);
  const body = root.initStruct(0, 1, 1);
  body.setU32(0, 1);
  if (cap) body.adopt(0, Orphan.cap(b, 0));
  return b.toFlat();
}

/** `levels` structs under the Join, then a capability. */
function deepCap(levels: number): Uint8Array {
  const b = new MessageBuilder({ firstWords: 256 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  let cur = root.initStruct(0, 1, 1);
  cur.setU32(0, 1);
  for (let i = 0; i < levels; i++) cur = cur.initStruct(0, 0, 1);
  cur.adopt(0, Orphan.cap(b, 0));
  return b.toFlat();
}

function local(frames: Uint8Array[], vat?: Vat): { replies: Uint8Array[]; closed: boolean } {
  const pair = new MemoryTransportPair();
  const conn = new RpcConnection(pair.a, undefined, vat);
  const replies: Uint8Array[] = [];
  for (const frame of frames) {
    if (conn.disconnected !== undefined) break;
    pair.b.send(frame);
    conn.pump();
    for (let f = pair.b.receive(); f !== null; f = pair.b.receive()) replies.push(f);
  }
  return { replies, closed: conn.disconnected !== undefined };
}

function readFrame(sock: Socket, state: { buf: Buffer }): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const take = (): Uint8Array | "end" | "wait" => {
      if (state.buf.length === 0) return sock.readableEnded ? "end" : "wait";
      const u = new Uint8Array(state.buf.buffer, state.buf.byteOffset, state.buf.byteLength);
      const n = frameLength(u);
      if (n === 0) return sock.readableEnded ? "end" : "wait";
      const frame = Uint8Array.from(u.subarray(0, n));
      state.buf = state.buf.subarray(n);
      return frame;
    };
    const finish = (got: Uint8Array | "end" | "wait"): boolean => {
      if (got instanceof Uint8Array) {
        cleanup();
        resolve(got);
        return true;
      }
      if (got === "end") {
        cleanup();
        resolve(null);
        return true;
      }
      return false;
    };
    if (finish(take())) return;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for a frame"));
    }, 5000);
    const onData = (chunk: Buffer): void => {
      state.buf = Buffer.concat([state.buf, chunk]);
      finish(take());
    };
    const onEnd = (): void => {
      finish(take());
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    function cleanup(): void {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("end", onEnd);
      sock.off("error", onError);
    }
    sock.on("data", onData);
    sock.on("end", onEnd);
    sock.on("error", onError);
  });
}

async function cppTalk(
  port: number,
  frames: Uint8Array[],
  expectClose: boolean,
): Promise<{ replies: Uint8Array[]; closed: boolean }> {
  const sock = createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", reject);
  });
  const state = { buf: Buffer.alloc(0) };
  const replies: Uint8Array[] = [];
  try {
    for (const frame of frames) {
      sock.write(frame);
      const reply = await readFrame(sock, state);
      if (reply === null) break;
      replies.push(reply);
    }
    let closed = sock.readableEnded;
    if (expectClose && !closed) {
      const extra = await readFrame(sock, state);
      if (extra !== null) replies.push(extra);
      closed = extra === null || sock.readableEnded;
    }
    return { replies, closed };
  } finally {
    sock.destroy();
  }
}

function compileVat(): string {
  const src = readFileSync(CPP_SRC);
  const hash = createHash("sha256").update(src).digest("hex").slice(0, 16);
  const bin = join(tmpdir(), `capnp-ts-echo-vat-${hash}`);
  if (existsSync(bin)) return bin;
  const which = spawnSync("which", ["capnp"], { encoding: "utf8" });
  if (which.status !== 0) throw new Error("capnp is not on PATH");
  const prefix = dirname(dirname(which.stdout.trim()));
  const env = {
    ...process.env,
    PKG_CONFIG_PATH: `${prefix}/lib/pkgconfig${
      process.env.PKG_CONFIG_PATH ? `:${process.env.PKG_CONFIG_PATH}` : ""
    }`,
  };
  const flags = spawnSync("pkg-config", ["--cflags", "--libs", "capnp-rpc"], { encoding: "utf8", env });
  if (flags.status !== 0) throw new Error(flags.stderr || "pkg-config capnp-rpc failed");
  const built = spawnSync(
    "g++",
    ["-std=c++20", "-O2", "-o", bin, CPP_SRC, ...flags.stdout.trim().split(/\s+/).filter(Boolean)],
    { encoding: "utf8", env },
  );
  if (built.status !== 0) throw new Error(built.stderr || built.stdout || "g++ failed");
  return bin;
}

let vatProc: ChildProcess | undefined;
let port = 0;

beforeAll(async () => {
  const bin = compileVat();
  const which = spawnSync("which", ["capnp"], { encoding: "utf8" });
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (which.status === 0 && which.stdout.trim().length > 0) {
    const lib = join(dirname(dirname(which.stdout.trim())), "lib");
    env.LD_LIBRARY_PATH = [lib, process.env.LD_LIBRARY_PATH]
      .filter((part) => part && part.length > 0)
      .join(":");
  }
  vatProc = spawn(bin, [], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  port = await new Promise<number>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("echo vat did not print a port")), 5000);
    vatProc!.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const nl = out.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      resolve(Number(out.slice(0, nl).trim()));
    });
    vatProc!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`echo vat exited ${code}`));
    });
  });
});

afterAll(() => {
  vatProc?.kill("SIGTERM");
});

async function sameBytes(frame: Uint8Array, closed: boolean, vat?: Vat, then?: Uint8Array): Promise<void> {
  const sent = then === undefined ? [frame] : [frame, then];
  const cpp = await cppTalk(port, sent, closed);
  const ts = local(sent, vat);
  expect(ts.replies.map(hex)).toEqual(cpp.replies.map(hex));
  expect(ts.closed).toBe(closed);
  expect(cpp.closed).toBe(closed);
  if (ts.replies.length === 0) return;
  const root = CapnpMessage.fromFlat(ts.replies[0]!).root();
  if (closed) {
    expect(Message_which(root)).toBe(Message.abort);
    expect(Exception_getType(root.getP(0))).toBe(Exception_Type.failed);
  } else {
    expect(Message_which(root)).toBe(Message.unimplemented);
  }
}

/** Join whose keyPart is the word `keyPart`, followed by the words `rest`. */
function joinKeyWords(keyPart: bigint, ...rest: bigint[]): Uint8Array {
  return flatSegments([[wpMakeStruct(0, 1, 1), BigInt(Message.join), wpMakeStruct(0, 1, 2), 1n, 0n, keyPart, ...rest]]);
}

describe("unimplemented echo against a C++ 1.6.1 vat", () => {
  const follow = joinQuestion();

  test("a Join whose keyPart is a capability pointer aborts and closes", async () => {
    for (const vat of [undefined, new Vat()]) {
      await sameBytes(joinKeyCap(0), true, vat);
      const root = CapnpMessage.fromFlat(local([joinKeyCap(0)], vat).replies[0]!).root();
      expect(Exception_getReason(root.getP(0))).toBe(CAP);
    }
  });

  test("a capability nested under keyPart aborts the same way", async () => {
    for (const frame of [joinKeyStructCap(), joinKeySlot(5, 5), joinKeyList(), joinKeyNested(), joinKeyCap(5)]) {
      await sameBytes(frame, true);
      await sameBytes(frame, true, new Vat());
    }
  });

  test("a double-far capability aborts, and so does a capability in every echoed kind", async () => {
    await sameBytes(joinDoubleFarCap(), true);
    await sameBytes(joinDoubleFarCap(), true, new Vat());
    for (const which of [Message.provide, Message.accept, Message.obsoleteSave, Message.obsoleteDelete, 14]) {
      await sameBytes(kindBody(which, true), true);
    }
  });

  test("a capability at the nesting limit is the depth error, one step in is the capability error", async () => {
    await sameBytes(deepCap(61), true);
    const inside = CapnpMessage.fromFlat(local([deepCap(61)]).replies[0]!).root();
    expect(Exception_getReason(inside.getP(0))).toBe(CAP);
    await sameBytes(deepCap(62), true);
    const limit = CapnpMessage.fromFlat(local([deepCap(62)]).replies[0]!).root();
    expect(Exception_getReason(limit.getP(0))).toBe(DEEP);
  });

  test("a Join with no capability pointer is echoed and the connection keeps serving", async () => {
    for (const vat of [undefined, new Vat()]) {
      await sameBytes(follow, false, vat, follow);
    }
    await sameBytes(joinKeyStruct(), false, undefined, follow);
  });

  test("other unimplemented messages with no capability pointer are echoed and keep serving", async () => {
    for (const which of [Message.provide, Message.accept, Message.obsoleteSave, Message.obsoleteDelete, 14]) {
      await sameBytes(kindBody(which, false), false, undefined, follow);
    }
  });

  test("a 5000000-word keyPart is echoed, and the connection keeps serving", async () => {
    const frame = joinKeyBytes(5_000_000 * 8);
    expect(frame.byteLength).toBe(40_000_056);
    const next = joinQuestion(99);
    const sent = [frame, next];
    const cpp = await cppTalk(port, sent, false);
    const ts = local(sent);
    expect(ts.closed).toBe(false);
    expect(cpp.closed).toBe(false);
    expect(ts.replies.length).toBe(2);
    expect(cpp.replies.length).toBe(2);
    expect(ts.replies[0]!.byteLength).toBe(40_000_088);
    expect(ts.replies[1]!.byteLength).toBe(72);
    for (let i = 0; i < 2; i++) {
      const a = ts.replies[i]!;
      const b = cpp.replies[i]!;
      expect(a.byteLength).toBe(b.byteLength);
      expect(
        Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
          Buffer.from(b.buffer, b.byteOffset, b.byteLength),
        ),
      ).toBe(true);
    }
  });

  test("a capability in a composite list under 60 structs is an invalid capability, not too deep", async () => {
    const frame = joinNestedCompositeCap(60);
    expect(frame.byteLength).toBe(544);
    expect(createHash("sha256").update(frame).digest("hex")).toBe(
      "6e4bb62076f3babe9b4352cc69b8ee2ed9eeddb19782c91324e8a8918bf95b66",
    );
    await sameBytes(frame, true);
    const root = CapnpMessage.fromFlat(local([frame]).replies[0]!).root();
    expect(root.getP(0) && Exception_getReason(root.getP(0))).toBe(CAP);
    expect(local([frame]).replies[0]!.byteLength).toBe(104);
  });

  test("a malformed keyPart aborts with the C++ size walk error", async () => {
    const cases: [Uint8Array, string][] = [
      [
        joinKeyWords(wpMakeList(0, ElemSize.Composite, 1), wpMakeList(1, ElemSize.Byte, 0), 5n),
        "expected elementTag->kind() == WirePointer::STRUCT [1 == 0]; Don't know how to handle non-STRUCT inline composite.",
      ],
      [joinKeyWords(7n), "Unknown pointer type."],
      [
        flatSegments([
          [wpMakeStruct(0, 1, 1), BigInt(Message.join), wpMakeStruct(0, 1, 2), 1n, 0n, wpMakeFar(true, 0, 1)],
          [wpMakeStruct(0, 9, 0), wpMakeStruct(0, 1, 0)],
        ]),
        "expected newSegment != nullptr [0 != nullptr]; Message contains double-far pointer to unknown segment.",
      ],
    ];
    for (const [frame, reason] of cases) {
      await sameBytes(frame, true);
      const root = CapnpMessage.fromFlat(local([frame]).replies[0]!).root();
      expect(Exception_getReason(root.getP(0))).toBe(reason);
    }
  });

  test("a zero-size keyPart pointing outside the segment is echoed", async () => {
    for (const keyPart of [wpMakeStruct(500, 0, 0), wpMakeStruct(-50, 0, 0)]) {
      await sameBytes(joinKeyWords(keyPart), false);
    }
    await sameBytes(flatSegments([[wpMakeStruct(0, 1, 1), BigInt(Message.join), wpMakeFar(false, 0, 1)], [wpMakeStruct(0, 1, 2), 1n, 0n, wpMakeStruct(9, 0, 0)]]), false);
  });

  test("a copy whose segments land on the traversal limit is refused", async () => {
    // Body words come out to exactly 8388608, which is not strictly under the limit.
    const frame = joinKeyBytes(8_388_599 * 8);
    await sameBytes(frame, true);
    const root = CapnpMessage.fromFlat(local([frame]).replies[0]!).root();
    expect(Exception_getReason(root.getP(0))).toBe(
      "expected size < network.receiveOptions.traversalLimitInWords [8388608 < 8388608]; size = 8388608; " +
        "Trying to send Cap'n Proto message larger than our single-message size limit. The " +
        "other side probably won't accept it (assuming its traversalLimitInWords matches " +
        "ours) and would abort the connection, so I won't send it.",
    );
  });
});
