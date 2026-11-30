/**
 * The Join echo is one walk with C++ 1.4.0's charges. These frames are the
 * reviewers' inputs; the pinned bytes are what that release answers.
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { ElemSize, Message as CapnpMessage, MessageBuilder, type Ptr } from "../../runtime/src/index.ts";
import { Exception_getReason, Message, Message_which } from "../src/rpc.capnp.ts";
import { MemoryTransportPair } from "../src/transport.ts";
import { RpcConnection, Vat } from "../src/vat.ts";

const DEEP = "expected nestingLimit > 0 [0 > 0]; Message is too deeply-nested.";
const TRAVERSAL = "Exceeded message traversal limit.  See capnp::ReaderOptions.";
const FOLLOW = "94b814f3f65c15f76149e281290ebe3544d3efbc8909fef5d0055a927e4505f3";

function sha(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

function word(buf: Uint8Array, i: number): bigint {
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getBigUint64(i * 8, true);
}

function talk(frames: Uint8Array[], vat?: Vat): { replies: Uint8Array[]; closed: boolean } {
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

function follow(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  root.initStruct(0, 1, 2).setU32(0, 99);
  return b.toFlat();
}

/** `levels` zero-data structs under Join, then a one-element composite. */
function nested(levels: number, leaf: "data" | "null" | "struct"): Uint8Array {
  const b = new MessageBuilder({ firstWords: 256 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  let cur = root.initStruct(0, 1, 1);
  cur.setU32(0, 1);
  for (let i = 0; i < levels; i++) cur = cur.initStruct(0, 0, 1);
  if (leaf === "data") cur.initCompositeList(0, 1, 1, 0).setU32(0, 0x11111111);
  else if (leaf === "null") cur.initCompositeList(0, 1, 0, 1);
  else cur.initCompositeList(0, 1, 0, 1).initStruct(0, 1, 0).setU32(0, 0xabc);
  return b.toFlat();
}

/** questionId 7, importedCap 42, 61 structs, composite element 0x11111111. */
function rev1(): Uint8Array {
  const b = new MessageBuilder({ firstWords: 256 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 7);
  const target = join.initStruct(0, 1, 1);
  target.setU16(4, 0);
  target.setU32(0, 42);
  let cur = join.initStruct(1, 0, 1);
  for (let i = 1; i < 61; i++) cur = cur.initStruct(0, 0, 1);
  cur.initCompositeList(0, 1, 1, 0).setU32(0, 0x11111111);
  return b.toFlat();
}

/** Inline composite whose tag claims `content` words and holds one real word. */
function claim(content: number): Uint8Array {
  const words = 6 + content + 1;
  const seg = new Uint8Array(words * 8);
  const s = new DataView(seg.buffer);
  const put = (i: number, w: bigint): void => s.setBigUint64(i * 8, w, true);
  put(0, (1n << 32n) | (1n << 48n));
  put(1, 12n);
  put(2, (1n << 32n) | (2n << 48n));
  put(3, 1n);
  put(4, 0n);
  put(5, 1n | (7n << 32n) | (BigInt(content) << 35n));
  put(6, (1n << 2n) | (1n << 32n));
  put(7, 0x11111111n);
  const frame = new Uint8Array(8 + seg.byteLength);
  const f = new DataView(frame.buffer);
  f.setUint32(0, 0, true);
  f.setUint32(4, words, true);
  frame.set(seg, 8);
  return frame;
}

function spillStruct(): Uint8Array {
  const dataWords = 1048569;
  const b = new MessageBuilder({ firstWords: dataWords + 16 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 1);
  const key = join.initStruct(1, 0, 2);
  const bytes = new Uint8Array(dataWords * 8);
  bytes[0] = 0x11;
  bytes[bytes.byteLength - 1] = 0x22;
  key.initPrimList(0, ElemSize.Byte, bytes.byteLength, 1, bytes);
  key.initStruct(1, 1, 0).setU32(0, 0xabcdef);
  return b.toFlat();
}

function spillList(): Uint8Array {
  const n = 1048584;
  const b = new MessageBuilder({ firstWords: n + 16 });
  const root = b.initRoot(1, 1);
  root.setU16(0, Message.join);
  const join = root.initStruct(0, 1, 2);
  join.setU32(0, 1);
  join.initCompositeList(1, n, 1, 0).setU32(0, 0x42);
  b.storeW(0, 8, 0x43n);
  return b.toFlat();
}

function expectEcho(frame: Uint8Array, digest: string, len: number, vat?: Vat): void {
  const got = talk([frame, follow()], vat);
  expect(got.closed).toBe(false);
  expect(got.replies.length).toBe(2);
  expect(got.replies[0]!.byteLength).toBe(len);
  expect(sha(got.replies[0]!)).toBe(digest);
  expect(got.replies[1]!.byteLength).toBe(72);
  expect(sha(got.replies[1]!)).toBe(FOLLOW);
}

function expectAbort(frame: Uint8Array, text: string): void {
  const got = talk([frame, follow()]);
  expect(got.closed).toBe(true);
  expect(got.replies.length).toBe(1);
  const root = CapnpMessage.fromFlat(got.replies[0]!).root();
  expect(Message_which(root)).toBe(Message.abort);
  expect(Exception_getReason(root.getP(0))).toBe(text);
}

function copiedJoin(echo: Uint8Array): Ptr {
  return CapnpMessage.fromFlat(echo).root().getP(0).getP(0);
}

describe("Join echo matches the C++ 1.4.0 copy", () => {
  test("61 structs then a one-word element are echoed, with the imported-cap target too", () => {
    const frame = rev1();
    expect(frame.byteLength).toBe(576);
    expect(sha(frame)).toBe("db2ccf82b190a9d01b45db87046eedab830cdb8825d37497773472a2c00a4b01");
    expectEcho(frame, "fdc7beacd2114ef6b46faed1d81d883007c7a71e036d2e93ccaa78b98338be44", 592);
    expectEcho(frame, "fdc7beacd2114ef6b46faed1d81d883007c7a71e036d2e93ccaa78b98338be44", 592, new Vat());
    const data = nested(61, "data");
    expect(data.byteLength).toBe(552);
    expectEcho(data, "f1583c8e0d234ff2171b600faa9a3b7ace3ceb5061413b3dc59c202f8203378f", 568);
    expectEcho(data, "f1583c8e0d234ff2171b600faa9a3b7ace3ceb5061413b3dc59c202f8203378f", 568, new Vat());
  });

  test("a null element pointer at 61 levels is echoed", () => {
    const frame = nested(61, "null");
    expect(frame.byteLength).toBe(552);
    expectEcho(frame, "612b95a4f015c51d504a6ac73f5a816a840ff6b1f6d2ebc73440bbb2117854c4", 568);
  });

  test("a pointer to a 1-word struct is echoed at 60 levels and too deep at 61", () => {
    const ok = nested(60, "struct");
    expect(ok.byteLength).toBe(552);
    expect(sha(ok)).toBe("706a374382b63e26384a77b06c2996649332d133a76b26f6bb795b75f7c1a1cb");
    expectEcho(ok, "11b4395038c7f678473373cc4a458f19ed612c4c44ff5eac5748fd9cd1b8f175", 568);
    expectAbort(nested(61, "struct"), DEEP);
  });

  test("62 levels are the depth error and the next Join is dropped", () => {
    expectAbort(nested(62, "data"), DEEP);
  });

  test("a 3000000-word claim is echoed and a 4500000-word claim is the traversal limit", () => {
    const small = claim(3_000_000);
    expect(small.byteLength).toBe(8 + (6 + 3_000_000 + 1) * 8);
    expectEcho(small, "202ce8114a9d82c3006a4498b27fefc60bf8fee989bcb55c170120ab28f5a296", 88);
    const hostile = claim(4_500_000);
    expect(hostile.byteLength).toBe(8 + (6 + 4_500_000 + 1) * 8);
    expectAbort(hostile, TRAVERSAL);
  });

  test("a key part past 1<<20 words is copied with the far pad and reads back", () => {
    const echo = talk([spillStruct()]).replies[0]!;
    expect(echo.byteLength).toBe(8_388_664);
    const msg = CapnpMessage.fromFlat(echo);
    expect(msg.segs.map((s) => s.words)).toEqual([1_048_579, 2]);
    expect(word(msg.segs[1]!.data, 0)).toBe(0x1_0000_0000n);
    expect(word(msg.segs[1]!.data, 1)).toBe(0xab_cdefn);
    const key = copiedJoin(echo).getP(1);
    const data = key.getData(0);
    expect(data.byteLength).toBe(1_048_569 * 8);
    expect(data[0]).toBe(0x11);
    expect(data[data.byteLength - 1]).toBe(0x22);
    expect(key.getP(1).getU32(0)).toBe(0xabcdef);

    const listEcho = talk([spillList()]).replies[0]!;
    expect(listEcho.byteLength).toBe(8_388_768);
    const listMsg = CapnpMessage.fromFlat(listEcho);
    expect(listMsg.segs.map((s) => s.words)).toEqual([8, 1_048_586]);
    expect(word(listMsg.segs[1]!.data, 0)).toBe(0x80_0047_0000_0001n);
    expect(word(listMsg.segs[1]!.data, 1)).toBe(0x1_0040_0020n);
    const list = copiedJoin(listEcho).getP(1);
    expect(list.listGetU32(0)).toBe(0x42);
    expect(list.listGetU32(1)).toBe(0x43);
    expect(list.listLen()).toBe(1_048_584);
  });
});
