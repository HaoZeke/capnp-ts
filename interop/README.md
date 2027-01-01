# Interop

Checks in this directory compare `@haozeke/capnp` and `@haozeke/capnp-rpc` with Cap'n Proto C++ 1.6.1 and with [c-capnproto](https://github.com/HaoZeke/c-capnproto).
You run them from the repository root.
The RPC how-to is [docs/orgmode/rpc.org](../docs/orgmode/rpc.org).

## CLI goldens

`packages/runtime/test/golden/` is the serialization oracle.
`capnp encode`, `capnp convert binary:packed`, and `capnp convert binary:canonical` produce those files with Cap'n Proto C++ 1.6.1.
Renew them with the fixture task:

```console
$ pixi run fixtures
$ pixi run fixtures-check
```

## Live Cap'n Proto C++ 1.6.1 RPC peer

`pixi.toml` installs `capnproto` 1.6 and a C++ compiler.
The task builds this workspace, builds the peers, and runs both directions:

```console
$ pixi run rpc-interop
```

The same steps by hand:

```console
$ bash interop/build-peer.sh
$ bash interop/run_rpc_interop.sh build-interop/rpc_peer_server interop/rpc_client.ts build-interop/rpc_peer
```

`build-peer.sh` runs `capnp compile -oc++` on `schema/adder.capnp` and `schema/interop.capnp`, then links `capnp-rpc`.
It writes `build-interop/rpc_peer_server` and `build-interop/rpc_peer`.

`run_rpc_interop.sh <adder-server> <adder-client.ts> [<rpc_peer>]` picks a free TCP port for each step.

1. `rpc_peer_server` serves `Adder`. `rpc_client.ts` calls `add(20, 22)` and expects `42`.
2. `rpc_peer serve` serves `Echo`. `rpc_scenarios.ts` runs the TypeScript client.
3. `rpc_server.ts` serves `Echo`. `rpc_peer client` runs the C++ client.

The script's last line is `All rpc interop assertions passed.`
The Echo scenarios cover pipelining, promise resolution, release, cancellation, embargo, exceptions, broken capabilities, and disconnect.

`rpc_peer` arguments:

```console
$ build-interop/rpc_peer serve <port>
$ build-interop/rpc_peer client <port> [scenario...]
```

`schema/adder.capnp` is the Adder interface, id `0xea01e10cbc414411`.
`schema/interop.capnp` is Echo, Counter, Sink, and Keep.
`interop/adder.capnp.ts` and `interop/interop.capnp.ts` are the TypeScript bindings.
`interop/rpc_common.ts` is `attach`, which feeds a `node:net` socket into `StreamTransport` and pumps the `RpcConnection`.

## Raw frames

`run_raw_frames.sh` sends the scenarios in `raw_frames.ts` to the C++ Echo server and to `rpc_server.ts`.
A match prints `== <name>: same`.

```console
$ bash interop/run_raw_frames.sh build-interop/rpc_peer
$ bun interop/raw_frames.ts --list
$ bun interop/raw_frames.ts <port> <scenario>
```

`run_raw_server.sh` runs the C++ client and `rpc_scenarios.ts` against `raw_server.ts`.

```console
$ bash interop/run_raw_server.sh build-interop/rpc_peer
```

You pass scenario names after the peer path.
The default list is `return-none`, `return-out-of-range`, `return-non-cap`, `return-far-cap`, `return-double-far-cap`, `return-echo-param`, and `return-after-finish`.
`FLOW_LIMIT`, when set for `run_raw_frames.sh`, is the word count both Echo servers give to `setFlowLimit`.
`rpc_peer serve-flow <port> <words>` configures the C++ peer with that limit.

## File descriptors

`fd_peer.c++` serves `schema/fdcap.capnp` on a unix socket and attaches a pipe to the bootstrap capability.
`packages/rpc/src/unix.ts` is `UnixFdTransport`.
The package entry point exports `StreamTransport`.
You import `UnixFdTransport` from that file in a checkout.
`packages/rpc/test/unix-fd.test.ts` compiles `packages/rpc/src/fdmsg.c` and the peer, then reads the byte `Q` from the received descriptor.
The test needs `capnp` and `pkg-config` `capnp-rpc`.

## c-capnproto builder

`run_c_twin.sh` compares `MessageBuilder` with the builder in a checkout of c-capnproto:

```console
$ bash interop/run_c_twin.sh ../c-capnproto
$ bash interop/run_c_twin.sh ../c-capnproto --random 20 --seed 1
```

`c_twin_cases.ts` builds each message and writes the same calls for C.
`c_twin.c` runs those calls and prints what it reads.
`c_twin.ts` compares the two sides.
In 1 segment the framed, packed, and canonical bytes match.
In small segments the far-pointer landing pads differ, so the script compares canonical bytes and each side reads the other's bytes.
The allocation order is in [docs/orgmode/architecture.org](../docs/orgmode/architecture.org).

`golden/c_twin.txt` is what C writes for the named messages.
`packages/runtime/test/c-twin.test.ts` reads it, so that test needs no C compiler.
`--write` renews the golden file.
`CC` and `CFLAGS` are the compiler and flags for `c_twin.c`.
