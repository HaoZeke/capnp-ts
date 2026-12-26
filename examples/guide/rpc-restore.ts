import type { Ptr, StructBuilder } from "@haozeke/capnp";
import { Client, ExportMap, MemoryTransportPair, RpcConnection, type RpcServer } from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    results.setU32(0, params.getU32(0) * 2);
  }
}

class Increment implements RpcServer {
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    results.setU32(0, params.getU32(0) + 1);
  }
}

async function settle(a: RpcConnection, b: RpcConnection): Promise<void> {
  for (let quiet = 0; quiet < 3; ) {
    const moved = a.pump() + b.pump();
    await new Promise((resolve) => setImmediate(resolve));
    quiet = moved === 0 ? quiet + 1 : 0;
  }
}

const main = Client.local(new Doubler());
const other = Client.local(new Increment());
const map = new ExportMap(main);
map.exportCap("other", other);
const pair = new MemoryTransportPair();
const caller = new RpcConnection(pair.a);
const callee = new RpcConnection(pair.b, undefined, undefined, { restorer: map.restore });
const named = caller.restore("other");
const pending = named.call(0x1234n, 0, (params) => {
  params.setU32(0, 4);
});
await settle(caller, callee);
const payload = await pending;
const value = payload.content.getU32(0);
payload.release();
named.release();
main.release();
other.release();
if (value !== 5) throw new Error(`restore ${value}`);
console.log(value);
