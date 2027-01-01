# @haozeke/capnp

Pure TypeScript Cap'n Proto **wire** runtime: stream framing, pointer
resolution, field accessors, packed codec, and canonicalization.

Part of the [HaoZeke/capnp-ts](https://github.com/HaoZeke/capnp-ts) monorepo.
Root [README](../../README.md) has the family parity table, AddressBook quick
start, install, and non-goals.

## Install

```console
$ npm install @haozeke/capnp
```

The v0.1.1 release publishes no tarball.
The v0.1.0 release publishes one, and so does each later release except v0.1.1.
[In a project](../../README.md#in-a-project) installs a release tarball from its address.
[From a GitHub checkout](../../README.md#from-a-github-checkout) packs and installs this tree locally.
That section runs `bun install`, `bun run build`, and `bun pm pack`, then `npm install` of `haozeke-capnp-0.3.0.tgz` in another directory.

Node >= 18 or Bun. Pure ESM; no native addon.

Package exports resolve compiled ESM and `.d.ts` declarations from `dist/`
(built with `bun run build` / `tsup`).

## Public API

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

- `@haozeke/capnp/packed`: `pack` / `unpack`
- `@haozeke/capnp/canonical`: `canonicalize` / `canonicalizeFlat`
- `@haozeke/capnp/schema`: `SchemaLoader`, `StructSchema`, `EnumSchema`, `InterfaceSchema`, `ConstSchema`, `AnnotationSchema`, `ListSchema`, `Type`
- `@haozeke/capnp/dynamic`: `DynamicStruct`, `DynamicList`, `DynamicEnum`, `DynamicCapability`, `DynamicValue`, `DynamicOrphan`
- `@haozeke/capnp/text`: `TextCodec`, `prettyPrint`, `stringify`, `encodeText`, `encodeTextBytes`, `decodeText`, `decodeTextBytes`, `splitTextMessages`
- `@haozeke/capnp/json`: `JsonCodec`, `encodeJson`, `encodeJsonBytes`, `decodeJson`, `splitJsonMessages`
- `@haozeke/capnp/cli`: `runCli`, `convertStream`, `evaluateSchemaPath` (CLI binary `capnp-ts`: `encode`, `decode`, `convert`, `eval`)

Module layers start from `kinds`, `endian`, `pointer`, and `message` / `builder`,
then build `serialize`, `packed`, `canonical`, and `schema` (feeding `dynamic`,
`text` / `json`, and `cli`). Codegen lives in `@haozeke/capnpc-ts`.

## Tests

From the monorepo root:

```console
$ bun test packages/runtime
```

Goldens under `test/golden/` are produced by `capnp` 1.6.1
(`scripts/gen-sample-fixtures.sh`).

## Security

Untrusted Cap'n streams need the default traversal and depth limits. 64 empty
parentheses still decode. A value inside 64 parentheses is `64-64: Parse error.`
1 more parenthesis or bracket is `64-64: Parse error.`
See [SECURITY.md](../../SECURITY.md).

## License

MIT.
