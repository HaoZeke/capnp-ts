import type { Ptr, StructBuilder } from "@haozeke/capnp";
import {
  type CallContext,
  MemoryTransportPair,
  RpcConnection,
  RpcStream,
  type RpcServer,
} from "@haozeke/capnp-rpc";

const IFACE = 0x1234n;
const WRITE = 0;
const DONE = 1;

class Sink implements RpcServer {
  total = 0;
  isStreaming(_interfaceId: bigint, methodId: number): boolean {
    return methodId === WRITE;
  }
  dispatch(
    _interfaceId: bigint,
    methodId: number,
    params: Ptr,
    _results: StructBuilder,
    ctx: CallContext,
  ): void {
    if (methodId === WRITE) {
      this.total += params.getData(0).length;
      return;
    }
    ctx.initResults(1, 0).setU64(0, BigInt(this.total));
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

const sink = new Sink();
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, sink);
const cap = caller.bootstrap();
await settle(caller, callee);
const stream = new RpcStream(cap);
const sends = [1, 2, 3].map((n) =>
  stream.send(IFACE, WRITE, (params) => {
    params.setU32(0, n);
    params.setData(0, new Uint8Array(n));
  }),
);
await settle(caller, callee);
await Promise.all(sends);
await stream.finish();
const done = cap.call(IFACE, DONE);
await settle(caller, callee);
const payload = await done;
const total = payload.content.getU64(0);
payload.release();
cap.release();
if (total !== 6n || sink.total !== 6) throw new Error(`stream total ${total}`);
console.log(total.toString());
