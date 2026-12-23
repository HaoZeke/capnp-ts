# Interop

CLI goldens under `packages/runtime/test/golden/` are the primary serialization
oracle (`capnp encode` / `convert binary:packed` / `binary:canonical` with
Cap'n Proto C++ 1.4.0).

## Live Cap'n Proto C++ 1.4.0 RPC peer

`rpc_peer.c++`, `build-peer.sh`, and `run_rpc_interop.sh` test
`@haozeke/capnp-rpc` against a real `capnp::EzRpcServer` / `EzRpcClient` in
both directions over TCP (`pixi run rpc-interop`).

## Live c-capnproto builder

`run_c_twin.sh` compares `MessageBuilder` with the builder of
[c-capnproto](https://github.com/HaoZeke/c-capnproto). It needs a C compiler
and a checkout of that library:

```console
$ bash interop/run_c_twin.sh ../c-capnproto
```

- `c_twin_cases.ts` builds each message with `MessageBuilder` and writes down
  the same calls for C.
- `c_twin.c` makes these calls with c-capnproto, and prints what it reads from
  the bytes it is given.
- `c_twin.ts` compares the two, for the named messages and for random ones
  (`--random N`, `--seed S`).

In one segment the framed, the packed and the canonical bytes are equal. In
small segments the landing pads of far pointers are in different places, so
there the canonical bytes are compared, and each side reads the bytes of the
other. The allocation order is in
[docs/orgmode/architecture.org](../docs/orgmode/architecture.org).

`golden/c_twin.txt` holds what C writes for the named messages.
`packages/runtime/test/c-twin.test.ts` reads it, so that test needs no C
compiler. `--write` renews the file.
