@0xbf5e831ac9f0d2a1;
# RPC interop test interface: served by capnp-C++ (interop/rpc_peer_server.c++),
# called by interop/rpc_client.ts. The interface id is ADDER_INTERFACE_ID
# in interop/adder.capnp.ts.

interface Adder @0xea01e10cbc414411 {
  add @0 (a :Int64, b :Int64) -> (sum :Int64);
}
