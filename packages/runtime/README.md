# @haozeke/capnp

Pure TypeScript Cap'n Proto **wire** runtime: stream framing, pointer
resolution, field accessors, packed codec, and canonicalization.

Part of the [HaoZeke/capnp-ts](https://github.com/HaoZeke/capnp-ts) monorepo.
Root [README](../../README.md) has the family parity table, AddressBook quick
start, install, and non-goals.

## Install

In 0.2.6 the package is not on the npm registry. The v0.1.1 release publishes no tarball.
The v0.1.0 release and the releases from v0.2.0 through v0.2.6 publish one.
npm and Bun install a tarball from its address: see
[In a project](../../README.md#in-a-project) for the commands.
[From a GitHub checkout](../../README.md#from-a-github-checkout) packs and installs this tree locally.
That section runs `bun install`, `bun run build`, and `bun pm pack`, then `npm install` of `haozeke-capnp-0.2.6.tgz` in another directory.
`npm install @haozeke/capnp` returns 404.
The first npm publish is 0.2.6.

Node ≥ 18 or Bun. Pure ESM; no native addon.

Package exports resolve compiled ESM and `.d.ts` declarations from `dist/`
(built with `bun run build` / `tsup`).

## Public surface

Import from the package root:

```typescript
import {
  Message,
  CapnpPointer,
  MessageBuilder,
  pack,
  unpack,
  serializeToFlat,
  canonicalizeFlat,
  CapnpError,
  DEFAULT_TRAVERSAL_WORDS,
  DEFAULT_DEPTH_LIMIT,
} from "@haozeke/capnp";
```

Subpath entry points (same modules):

- `@haozeke/capnp/packed` — `pack` / `unpack`
- `@haozeke/capnp/canonical` — `canonicalize` / `canonicalizeFlat`
- `@haozeke/capnp/schema`: `SchemaLoader`, `StructSchema`, `EnumSchema`, `InterfaceSchema`, `ConstSchema`, `AnnotationSchema`, `ListSchema`, `Type`
- `@haozeke/capnp/dynamic`: `DynamicStruct`, `DynamicList`, `DynamicEnum`, `DynamicCapability`, `DynamicValue`, `DynamicOrphan`
- `@haozeke/capnp/text`: `TextCodec`, `prettyPrint`, `stringify`, `encodeText`, `encodeTextBytes`, `decodeText`, `decodeTextBytes`, `splitTextMessages`
- `@haozeke/capnp/json`: `JsonCodec`, `encodeJson`, `encodeJsonBytes`, `decodeJson`, `splitJsonMessages`
- `@haozeke/capnp/cli`: `runCli`, `convertStream`, `evaluateSchemaPath` (CLI binary `capnp-ts`: `encode`, `decode`, `convert`, `eval`)

Layers: `kinds` → `endian` → `pointer` → `message` / `builder` →
(`serialize` | `packed` | `canonical` | `schema` → `dynamic` → `text` / `json` → `cli`). Codegen lives in
`@haozeke/capnpc-ts`.

## Tests

From the monorepo root:

```console
$ bun test packages/runtime
```

Goldens under `test/golden/` are produced by `capnp` 1.4.0
(`scripts/gen-sample-fixtures.sh`).

## Security

Untrusted Cap'n streams need the default traversal and depth limits. 64 empty
parentheses still decode. A value inside 64 parentheses is `64-64: Parse error.`
1 more parenthesis or bracket is `64-64: Parse error.`
See [SECURITY.md](../../SECURITY.md).

## License

MIT.
