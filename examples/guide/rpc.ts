import type { Ptr, StructBuilder } from "@haozeke/capnp";
import { MemoryTransportPair, RpcConnection, type RpcServer } from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  dispatch(
    _interfaceId: bigint,
    _methodId: number,
    params: Ptr,
    results: StructBuilder,
  ): void {
    results.setU32(0, params.getU32(0) * 2);
  }
}

const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, new Doubler());
const cap = caller.bootstrap();
callee.pump();
caller.pump();

const pending = cap.call(0x1234n, 0, (params) => {
  params.setU32(0, 21);
});
callee.pump();
caller.pump();
const payload = await pending;
const value = payload.content.getU32(0);
payload.release();
cap.release();
if (value !== 42) throw new Error(`rpc result ${value}`);
console.log(value);
