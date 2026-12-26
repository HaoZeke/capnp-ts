import type { Ptr, StructBuilder } from "@haozeke/capnp";
import {
  type CallContext,
  Client,
  MemoryTransportPair,
  RpcConnection,
  type RpcServer,
} from "@haozeke/capnp-rpc";

const IFACE = 0x1234n;

class Counter implements RpcServer {
  seen: number[] = [];
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    const n = params.getU32(0);
    this.seen.push(n);
    results.setU32(0, n + 1);
  }
}

class Factory implements RpcServer {
  made: Counter[] = [];
  dispatch(
    _interfaceId: bigint,
    _methodId: number,
    _params: Ptr,
    _results: StructBuilder,
    ctx: CallContext,
  ): void {
    const counter = new Counter();
    this.made.push(counter);
    ctx.setResultCap(ctx.initResults(0, 1), 0, Client.local(counter).hook);
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

const factory = new Factory();
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, factory);
const counter = caller.bootstrap().call(IFACE, 0).pipeline(0);
const pending = counter.call(IFACE, 0, (params) => {
  params.setU32(0, 6);
});
await settle(caller, callee);
const payload = await pending;
const value = payload.content.getU32(0);
payload.release();
counter.release();
if (value !== 7 || factory.made[0]?.seen[0] !== 6) throw new Error(`pipeline ${value}`);
console.log(value);
