import type { Ptr, StructBuilder } from "@haozeke/capnp";
import { MemoryTransportPair, RpcConnection, type RpcServer, Vat } from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    results.setU32(0, params.getU32(0) * 2);
  }
}

const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a, undefined, new Vat());
const callee = new RpcConnection(pair.b, new Doubler(), new Vat());
const bootstrap = caller.sendBootstrap();
callee.pump();
caller.pump();
if (caller.isFailed(bootstrap)) throw new Error("bootstrap failed");
caller.sendJoin(0, 7, 1, 0);
callee.pump();
caller.pump();
const message = caller.disconnected?.message ?? "";
if (!message.includes("Peer did not implement required RPC message type")) {
  throw new Error(`join left the connection up: ${message}`);
}
console.log("unimplemented");
