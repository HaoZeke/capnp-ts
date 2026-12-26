import type { Ptr, StructBuilder } from "@haozeke/capnp";
import {
  type Introduction,
  MemoryTransportPair,
  RpcConnection,
  type RpcServer,
  Vat,
} from "@haozeke/capnp-rpc";

class Marked implements RpcServer {
  calls = 0;
  constructor(private readonly mark: number) {}
  dispatch(_interfaceId: bigint, _methodId: number, _params: Ptr, results: StructBuilder): void {
    this.calls++;
    results.setU32(0, this.mark);
  }
}

const nonce = 0x5eedn;
const carolWhere: Introduction = { vineId: 0, host: "10.0.0.2", port: 5001 };
const bobVat = new Vat();
const hosted = new Marked(42);
const sidecar = new Marked(1000);

const aliceBob = new MemoryTransportPair();
const aliceToBob = new RpcConnection(aliceBob.a);
const bobFromAlice = new RpcConnection(aliceBob.b, hosted, bobVat);
const bootstrap = aliceToBob.sendBootstrap();
bobFromAlice.pump();
aliceToBob.pump();
if (aliceToBob.isFailed(bootstrap)) throw new Error("bootstrap failed");

const carolBob = new MemoryTransportPair();
const carolToBob = new RpcConnection(carolBob.a);
const bobFromCarol = new RpcConnection(carolBob.b, sidecar, bobVat);
const side = carolToBob.sendBootstrap();
bobFromCarol.pump();
carolToBob.pump();
if (carolToBob.isFailed(side)) throw new Error("sidecar bootstrap failed");

const provide = aliceToBob.sendProvide(0, carolWhere, nonce);
bobFromAlice.pump();
aliceToBob.pump();
if (aliceToBob.isFailed(provide) || bobFromAlice.pendingProvisions().length !== 1) {
  throw new Error("provide failed");
}

const claim = carolToBob.sendAccept(nonce);
bobFromCarol.pump();
carolToBob.pump();
if (carolToBob.isFailed(claim)) throw new Error("accept failed");
const claimedId = carolToBob.answerCapId(claim);
const question = carolToBob.sendCall(claimedId, 0x1234n, 0);
bobFromCarol.pump();
carolToBob.pump();
const value = carolToBob.answerContent(question)?.getU32(0);
if (value !== 42 || hosted.calls !== 1 || sidecar.calls !== 0) {
  throw new Error(`handoff ${value} hosted=${hosted.calls} sidecar=${sidecar.calls}`);
}
console.log(value);
