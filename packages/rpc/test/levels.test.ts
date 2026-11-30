import { Message as CapnpMessage, MessageBuilder } from "@haozeke/capnp";
import { describe, expect, test } from "bun:test";

import { RpcConnection } from "../src/index.ts";
import {
  Message,
  MESSAGE_DWORDS,
  MESSAGE_PWORDS,
  Message_which,
  Call_getQuestionId,
  Message_getUnimplemented,
  Message_getCall,
} from "../src/rpc.capnp.ts";
import { MemoryTransportPair } from "../src/transport.ts";
import { IFACE } from "./support.ts";

describe("a peer that does not implement a required message", () => {
  test("an Unimplemented echo of a Call aborts the connection", () => {
    const pair = new MemoryTransportPair();
    const a = new RpcConnection(pair.a);
    const q = a.sendCall(0, IFACE, 0);
    const sent = CapnpMessage.fromFlat(pair.b.receive()!).root();
    expect(Call_getQuestionId(Message_getCall(sent))).toBe(q);

    const b = new MessageBuilder();
    const root = b.initRoot(MESSAGE_DWORDS, MESSAGE_PWORDS);
    root.setU16(0, Message.unimplemented);
    root.setP(0, sent);
    pair.b.send(b.toFlat());
    a.pump();
    expect(a.isFailed(q)).toBe(true);
    expect(a.disconnected?.message).toContain("required RPC message type");
    expect(Message_which(CapnpMessage.fromFlat(pair.b.receive()!).root())).toBe(Message.abort);
    expect(Message_which(Message_getUnimplemented(CapnpMessage.fromFlat(b.toFlat()).root()))).toBe(
      Message.call,
    );
  });
});
