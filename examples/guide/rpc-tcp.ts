import { connect, createServer, type Socket } from "node:net";
import type { Ptr, StructBuilder } from "@haozeke/capnp";
import { RpcConnection, RpcError, StreamTransport, type RpcServer } from "@haozeke/capnp-rpc";

class Doubler implements RpcServer {
  dispatch(_interfaceId: bigint, _methodId: number, params: Ptr, results: StructBuilder): void {
    results.setU32(0, params.getU32(0) * 2);
  }
}

function attach(sock: Socket, bootstrap?: RpcServer): RpcConnection {
  const transport = new StreamTransport((bytes) => {
    if (!sock.destroyed) sock.write(bytes);
  });
  const conn = new RpcConnection(transport, bootstrap);
  sock.on("data", (chunk: Buffer) => {
    transport.feed(new Uint8Array(chunk));
    conn.pump();
  });
  sock.on("close", () => {
    conn.disconnect(new RpcError("connection closed", "disconnected"));
  });
  sock.on("error", () => {
    conn.disconnect(new RpcError("connection closed", "disconnected"));
  });
  return conn;
}

const server = createServer((sock) => {
  attach(sock, new Doubler());
});
await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve());
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
const sock = await new Promise<Socket>((resolve, reject) => {
  const next = connect({ host: "127.0.0.1", port: address.port });
  next.once("connect", () => resolve(next));
  next.once("error", reject);
});
const caller = attach(sock);
const cap = caller.bootstrap();
const pending = cap.call(0x1234n, 0, (params) => {
  params.setU32(0, 21);
});
const payload = await pending;
const value = payload.content.getU32(0);
payload.release();
cap.release();
sock.end();
await new Promise<void>((resolve) => {
  server.close(() => resolve());
});
if (value !== 42) throw new Error(`tcp ${value}`);
console.log(value);
