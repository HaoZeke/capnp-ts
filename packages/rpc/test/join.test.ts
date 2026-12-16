/**
 * Incoming `Join` is unimplemented, as Cap'n Proto C++ 1.4.0 does.
 * `rpc.c++` `handleMessage` has no Join arm; the default copies the
 * message with `setUnimplemented`.
 *
 * The expected flat bytes are the reply from that C++ release (source
 * tag v1.4.0) for one Join whose question id is 1 and whose key part is
 * null. A two-party server (`TwoPartyVatNetwork` side SERVER and
 * `RpcSystem<twoparty::VatId>` with a null bootstrap) was given that
 * frame on a socketpair, and these are the bytes read back.
 */
import { describe, expect, test } from "bun:test";
import {
  Message as WireMessage,
  MessageBuilder,
  type Ptr,
  type StructBuilder,
} from "../../runtime/src/index.ts";

import {
  Join_getKeyPart,
  Join_getQuestionId,
  Join_getTarget,
  MESSAGE_DWORDS,
  MESSAGE_PWORDS,
  Message,
  Message_getJoin,
  Message_which,
  MessageTarget,
  MessageTarget_getImportedCap,
  MessageTarget_which,
} from "../src/rpc.capnp.ts";
import {
  JoinKeyPart_getJoinId,
  JoinKeyPart_getPartCount,
  JoinKeyPart_getPartNum,
} from "../src/rpc-twoparty.capnp.ts";
import { MemoryTransportPair } from "../src/transport.ts";
import { RpcConnection, type RpcServer, Vat } from "../src/vat.ts";

/** C++ 1.4.0 unimplemented echo of the Join frame below. */
const CPP_JOIN_ECHO =
  "00000000080000000000000001000100000000000000000000000000010001000c000000000000000000000001000200010000000000000000000000000000000000000000000000";

/** Join, question id 1, null key part. Same frame the C++ server was fed. */
function joinQuestion1(): Uint8Array {
  const b = new MessageBuilder();
  const root = b.initRoot(MESSAGE_DWORDS, MESSAGE_PWORDS);
  root.setU16(0, Message.join);
  root.initStruct(0, 1, 2).setU32(0, 1);
  return b.toFlat();
}

function replyHex(vat?: Vat): string {
  const pair = new MemoryTransportPair();
  const conn = new RpcConnection(pair.a, undefined, vat);
  pair.b.send(joinQuestion1());
  conn.pump();
  const frames: Uint8Array[] = [];
  for (let f = pair.b.receive(); f !== null; f = pair.b.receive()) frames.push(f);
  expect(frames).toHaveLength(1);
  return Buffer.from(frames[0]!).toString("hex");
}

class CountingServer implements RpcServer {
  calls = 0;
  dispatch(_interfaceId: bigint, _methodId: number, _params: Ptr, results: StructBuilder): void {
    this.calls++;
    results.setU32(0, this.calls);
  }
}

describe("RPC level 4: Join", () => {
  test("a Join with question id 1 is the C++ unimplemented echo, with and without a Vat", () => {
    expect(replyHex()).toBe(CPP_JOIN_ECHO);
    expect(replyHex(new Vat())).toBe(CPP_JOIN_ECHO);
  });

  test("sendJoin still sends Join", () => {
    const pair = new MemoryTransportPair();
    const conn = new RpcConnection(pair.a);
    const qid = conn.sendJoin(7, 9, 4, 2);
    const frames: Uint8Array[] = [];
    for (let frame = pair.b.receive(); frame !== null; frame = pair.b.receive()) {
      frames.push(frame);
    }
    expect(frames).toHaveLength(1);
    const root = WireMessage.fromFlat(frames[0]!).root();
    expect(Message_which(root)).toBe(Message.join);
    const join = Message_getJoin(root);
    expect(Join_getQuestionId(join)).toBe(qid);
    const target = Join_getTarget(join);
    expect(MessageTarget_which(target)).toBe(MessageTarget.importedCap);
    expect(MessageTarget_getImportedCap(target)).toBe(7);
    const key = Join_getKeyPart(join);
    expect(JoinKeyPart_getJoinId(key)).toBe(9);
    expect(JoinKeyPart_getPartCount(key)).toBe(4);
    expect(JoinKeyPart_getPartNum(key)).toBe(2);
  });
});

describe("malformed messages are answered, not thrown out of", () => {
  test("a Provide with no body does not disturb the vat", () => {
    const pair = new MemoryTransportPair();
    const vat = new RpcConnection(pair.b, new CountingServer(), new Vat());
    const b = new MessageBuilder();
    const root = b.initRoot(MESSAGE_DWORDS, MESSAGE_PWORDS);
    root.setU16(0, Message.provide);
    pair.a.send(b.toFlat());

    // The peer picks the shape; a truncated one must not crash the loop.
    expect(() => vat.pump()).not.toThrow();
  });
});
