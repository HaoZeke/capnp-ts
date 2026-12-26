# `@haozeke/capnp-rpc`

Cap'n Proto RPC vat for the pure TypeScript runtime (`@haozeke/capnp`).
Levels 1 through 3, over a transport you supply.

Part of the [HaoZeke/capnp-ts](https://github.com/HaoZeke/capnp-ts) monorepo.
The how-to is [docs/orgmode/rpc.org](../../docs/orgmode/rpc.org).
The rendered manual is [capnp-ts.rgoswami.me](https://capnp-ts.rgoswami.me).

## Install

`@haozeke/capnp` and `@haozeke/capnp-rpc` are not on the npm registry in 0.2.5.
From a checkout of this repository:

```console
$ bun install
$ bun run build
$ bun examples/guide/rpc.ts
```

In another project, after that build, pack the packages with `bun pm pack` and install the tarballs.
[From a GitHub checkout](../../README.md#from-a-github-checkout) has the commands.
This package depends on `@haozeke/capnp`, so the consumer `package.json` puts `haozeke-capnp-0.2.5.tgz` in `overrides`.
The packages are ESM. Set `"type": "module"` in that project's `package.json`.
Node is 18 or newer.

From 0.2.6 the registry names work.
This command is available from 0.2.6:

```console
$ npm install @haozeke/capnp
$ npm install @haozeke/capnp-rpc
```

When you type-check with `skipLibCheck: false`, include `esnext.disposable` (or `es2025` or a later lib) in `compilerOptions.lib`.
`AbortSignal` comes from `DOM`, `@types/node`, or `@types/bun`.

## One call

`examples/guide/rpc.ts` doubles a `UInt32` across `MemoryTransportPair`.
You serve an `RpcServer` on one `RpcConnection`, take `bootstrap()` on the other, and `pump()` both ends.
`Client.call` sends the method.
`release` drops the capability.

Further samples in `examples/guide/`:

| File | What it prints |
| --- | --- |
| `rpc-pipeline.ts` | `7` |
| `rpc-cancel.ts` | `1 canceled` |
| `rpc-stream.ts` | `6` |
| `rpc-tail.ts` | `41` |
| `rpc-membrane.ts` | `42 revoked` |
| `rpc-save.ts` | `ref-for-alice 42` |
| `rpc-restore.ts` | `5` |
| `rpc-tcp.ts` | `42` |
| `rpc-handoff.ts` | `42` |
| `rpc-join.ts` | `unimplemented` |

## Levels

- **Level 1.** `Vat`, `RpcConnection`, `Client`, `RpcPromise`, explicit reference counts, promise pipelining, `Resolve`, `Disembargo`, cancellation (`Finish`, `allowCancellation`, `CallContext.signal`), tail calls (`CallContext.tailCall`), abort and disconnect, streaming (`RpcStream`, 65536 byte window or `Transport.getSendBufferSize()`, opt-in `AdaptiveStreamWindow`), membranes (`membrane`, `reverseMembrane`, `MembranePolicy`, `RevocablePolicy`).
- **Level 2.** `Persistent` (`savePersistent`, `servePersistent`, interface id `0xc8cb212fcd9f5691`). You keep SturdyRefs yourself. `ObsoleteSave` and `ObsoleteDelete` are answered `Unimplemented`.
- **Level 3.** `Provide` and `Accept`, including `Accept.embargo`, over `rpc-threeparty.capnp`, when you pass a `Vat`. A connection with no `Vat` echoes those messages as `Unimplemented`.
- **Level 4.** Incoming `Join` is echoed as `Unimplemented`, with or without a `Vat`, matching Cap'n Proto C++ 1.4.0.

## Tests

From the repository root, after `bun run build`:

```console
$ bun test packages/rpc
```

Live calls against Cap'n Proto C++ 1.4.0:

```console
$ pixi run rpc-interop
```

The commands and the scenario list are in [interop/README.md](../../interop/README.md).

## License

MIT. See [LICENSE](LICENSE).
