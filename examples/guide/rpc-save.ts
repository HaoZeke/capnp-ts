import type { Ptr, StructBuilder } from "@haozeke/capnp";
import {
  MemoryTransportPair,
  RpcConnection,
  type RpcServer,
  savePersistent,
  servePersistent,
} from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    results.setU32(0, params.getU32(0) * 2);
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

let owner = "";
const keep = servePersistent(new Doubler(), (params, results) => {
  owner = params.getText(0);
  results.setText(0, `ref-for-${owner}`);
});
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, keep);
const cap = caller.bootstrap();
const saved = savePersistent(cap, (params) => {
  params.setText(0, "alice");
});
await settle(caller, callee);
const payload = await saved;
const sturdy = payload.content.getText(0);
payload.release();
const doubled = cap.call(0x1234n, 0, (params) => {
  params.setU32(0, 21);
});
await settle(caller, callee);
const answer = await doubled;
const value = answer.content.getU32(0);
answer.release();
cap.release();
if (sturdy !== "ref-for-alice" || owner !== "alice" || value !== 42) {
  throw new Error(`save ${sturdy} owner=${owner} value=${value}`);
}
console.log(`${sturdy} ${value}`);
