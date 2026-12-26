import type { Ptr, StructBuilder } from "@haozeke/capnp";
import {
  type CallContext,
  MemoryTransportPair,
  RpcConnection,
  type RpcServer,
} from "@haozeke/capnp-rpc";

class Slow implements RpcServer {
  started = 0;
  aborted = 0;
  dispatch(
    _interfaceId: bigint,
    _methodId: number,
    _params: Ptr,
    _results: StructBuilder,
    ctx: CallContext,
  ): Promise<void> {
    this.started++;
    ctx.allowCancellation();
    ctx.signal.addEventListener("abort", () => {
      this.aborted++;
    });
    return new Promise(() => {});
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

const slow = new Slow();
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, slow);
const pending = caller.bootstrap().call(0x1234n, 0);
const outcome = pending.then(
  (payload) => {
    payload.release();
    return "acked";
  },
  (error: Error) => error.message,
);
await settle(caller, callee);
if (slow.started !== 1) throw new Error("call did not start");
pending.release();
await settle(caller, callee);
const message = await outcome;
if (slow.aborted !== 1 || message !== "acked" || caller.disconnected !== undefined) {
  throw new Error(`cancel aborted=${slow.aborted} message=${message}`);
}
console.log(`${slow.aborted} canceled`);
