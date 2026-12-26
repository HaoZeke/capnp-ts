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

class Proxy implements RpcServer {
  dispatch(
    interfaceId: bigint,
    methodId: number,
    params: Ptr,
    _results: StructBuilder,
    ctx: CallContext,
  ): Promise<void> {
    const cap = new Client(ctx.getCap(params.getP(0)));
    const n = params.getU32(0);
    return ctx.tailCall(cap, interfaceId, methodId, (forward) => {
      forward.setU32(0, n);
    }, 1, 0).finally(() => cap.release());
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

const local = new Counter();
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, new Proxy());
const pending = caller.bootstrap().call(
  IFACE,
  0,
  (params, caps) => {
    params.setU32(0, 40);
    caps.setCap(params, 0, Client.local(local).hook);
  },
  1,
  1,
);
await settle(caller, callee);
const payload = await pending;
const value = payload.content.getU32(0);
payload.release();
if (value !== 41 || local.seen[0] !== 40) throw new Error(`tail ${value}`);
console.log(value);
