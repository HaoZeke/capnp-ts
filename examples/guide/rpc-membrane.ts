import type { Ptr, StructBuilder } from "@haozeke/capnp";
import { Client, membrane, RevocablePolicy, type RpcServer } from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  calls = 0;
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    this.calls++;
    results.setU32(0, params.getU32(0) * 2);
  }
}

const server = new Doubler();
const policy = new RevocablePolicy();
const wrapped = membrane(Client.local(server), policy);
const first = await wrapped.call(0x1234n, 0, (params) => {
  params.setU32(0, 21);
});
const value = first.content.getU32(0);
first.release();
policy.revoke("revoked");
await new Promise((resolve) => setImmediate(resolve));
let rejected = "";
try {
  await wrapped.call(0x1234n, 0, (params) => {
    params.setU32(0, 1);
  });
} catch (error) {
  rejected = error instanceof Error ? error.message : String(error);
}
wrapped.release();
if (value !== 42 || server.calls !== 1 || rejected !== "revoked") {
  throw new Error(`membrane ${value} calls=${server.calls} rejected=${rejected}`);
}
console.log(`${value} ${rejected}`);
