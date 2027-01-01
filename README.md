# capnp-ts

[![Cap'n Proto: capnp-ts](https://capnp-ts.rgoswami.me/capnp-ts-shield.svg)](https://capnp-ts.rgoswami.me/)
[![Mapped on SciMap](https://scimap.rgoswami.me/scimap-shield.svg)](https://scimap.rgoswami.me/#repo=capnp-ts)
[![Cite with OokCite](https://ookcite.turtletech.us/ookcite-shield.svg)](https://capnp-ts.rgoswami.me/citing.html)

Pure TypeScript [Cap'n Proto](https://capnproto.org) wire runtime and
`capnpc-ts` schema-compiler plugin. Same product family as
[capnp-fortran](https://github.com/HaoZeke/capnp-fortran),
[capnp-janet](https://github.com/HaoZeke/capnp-janet), and
[c-capnproto](https://github.com/HaoZeke/c-capnproto): encoding.html first,
zero-copy segment views, defensive traversal limits, and CLI golden parity
where claimed.

**Status:** `0.3.0`. Runtime provides a message reader, stream
framing, multi-segment builder, packed codec, canonical form, orphans,
deep-copy, and list upgrade/downgrade views. Packed and canonical match
Cap'n C++ 1.6.1 AddressBook goldens **byte-for-byte** (see
[`addressbook.bin`](packages/runtime/test/golden/addressbook.bin),
288 B, then `addressbook.packed.bin` 151 B,
`addressbook.canonical.bin` 272 B; proven by `packed.test.ts` and
`canonical.test.ts`). `capnpc-ts` walks a framed `CodeGeneratorRequest` and
emits typed ESM readers and builders (structs, const-map enums, unions/`which`,
schema defaults, UInt64 via `getU64`/`bigint`). RPC is distributed as a separate package,
not as part of the wire runtime.

Packages:

| Package | Role |
|---------|------|
| [`@haozeke/capnp`](packages/runtime/README.md) | Wire runtime, dynamic reflection, text/JSON codecs, `capnp-ts` CLI |
| [`@haozeke/capnpc-ts`](packages/codegen/README.md) | `capnp compile -o` plugin (typed struct/enum/union emit) |
| [`@haozeke/capnp-rpc`](packages/rpc/README.md) | Cap'n Proto RPC vat (levels 1 through 3, streaming, membranes) |

Independent from `jdiaz5513/capnp-ts`, libcapnp / node-capnp FFI
wrappers, and Cap'n Web.

[Manual](https://capnp-ts.rgoswami.me/) |
[Getting started](https://capnp-ts.rgoswami.me/getting-started) |
[Usage](https://capnp-ts.rgoswami.me/usage) |
[API reference](https://capnp-ts.rgoswami.me/reference) |
[Cap'n Proto 1.6.1 parity](https://capnp-ts.rgoswami.me/parity) |
[Contributing](https://capnp-ts.rgoswami.me/contributing) |
[RPC](https://capnp-ts.rgoswami.me/rpc) |
[Citing and badges](https://capnp-ts.rgoswami.me/citing.html) |
[Org sources](docs/orgmode/index.org)
Security: [SECURITY.md](SECURITY.md).

## Features (current)

- Stream-framed deserialize (copy) and zero-copy view of a caller buffer
- Struct / list / far / double-far / capability pointer resolution
- Scalar field readers (`u8`/`u16`/`u32`/`u64`/`f32`/`f64`/`bool`) with past-end
  defaults and schema-default XOR (`get*` / `set*` take optional `dflt`)
- Text, Data, pointer lists, primitive lists, bit-lists; composite list elements
- Schema-evolution list upgrade/downgrade for supported shapes (see runtime
  `list-evolution.ts`): encoding.html Void upgrades, Bool/bit refuses; prim and
  pointer list to struct field `@0` views; composite downgrade to prim/Text;
  cross-width primitive demotion matrix (u64/u32/u16/u8 field-`@0` reads)
- Stream segment-table serialize (`serializeToFlat` / `frameSegments`)
- Multi-segment `MessageBuilder` arena with far / double-far pointer paths
- Same-message orphan `disown` / `adopt`; cross-message `deepCopyPtr` / `structSetP`
- `Orphan.dispose()` zeros an orphan that was never adopted, the way Cap'n
  Proto C++ 1.6.1 does when an orphan is dropped. It zeros the object body and
  its children. It zeros far landing pads. It releases a capability the orphan
  references. A second dispose() after one that returned does nothing. When
  dispose() throws, the orphan stays alive and isNull stays false. dispose()
  after adopt() leaves the adopted object in place.
- Runtime schema reflection (`SchemaLoader`, `StructSchema`, `EnumSchema`,
  `ListSchema`, `InterfaceSchema`, `ConstSchema`, `AnnotationSchema`, `Type`,
  generic `Brand` substitution, annotation inspection) and dynamic value API
  (`DynamicStruct`, `DynamicList`, `DynamicEnum`, `DynamicCapability`,
  `DynamicOrphan`, schema-evolution defaults and list up/downgrade)
- `capnpc-ts` emits schema `Field.defaultValue` into scalar and Text/Data
  getters; generated scalar setters use the same XOR defaults
- Packed codec (`pack` / `unpack`) matching Cap'n C++ 1.6.1 byte for byte on
  AddressBook (`pack(addressbook.bin) == addressbook.packed.bin`, 151 B)
- Canonical form (`canonicalize` / `canonicalizeFlat`) matching
  `capnp convert binary:canonical` byte for byte on AddressBook
  (`canonicalizeFlat(addressbook.bin) == addressbook.canonical.bin`, 272 B)
- Cap'n Proto text-format encoder and decoder (`TextCodec`, `prettyPrint`,
  `stringify`, `encodeText`, `decodeText`, `splitTextMessages`) matching
  `capnp decode` pretty/short output and `capnp encode` literal syntax.
  In 0.2.5 `decodeText` does not apply `DEFAULT_DEPTH_LIMIT`.
  64 nested parentheses still reach the type check.
  64 nested brackets do the same.
  From 0.2.6 the text lexer rejects depth past 64.
  Parentheses and brackets share 1 counter and stop at 64, as in Cap'n Proto 1.6.1.
  64 empty () decode.
  A value inside 64 parentheses is a parse error, `64-64: Parse error.`
  64 [] into AddressBook fail with `expected expression.isTuple(); Input does not contain a struct.`
  1 more parenthesis or bracket is `64-64: Parse error.`
- Cap'n Proto compat JSON codec (`JsonCodec`, `encodeJson`, `decodeJson`,
  `splitJsonMessages`) matching `capnp/compat/json.h` defaults and `$Json`
  annotations (`name`, `flatten`, `discriminator`, `hex`, `base64`).
  `decodeJson` and `JsonCodec.decode` accept 64 nested objects.
  `maxNestingDepth` defaults to `DEFAULT_DEPTH_LIMIT`, which is 64.
  65 nested objects throw `CapnpError` with code `DEPTH` and the message
  `expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.`, as in Cap'n Proto C++ 1.6.1.
  64 nested arrays pass that depth check and then throw `CapnpError` with code `JSON` and the message `expected JSON object`.
  65 nested arrays throw that same `DEPTH` error.
- `capnp-ts` CLI (`packages/runtime/bin/capnp-ts.mjs`, `@haozeke/capnp/cli`)
  implementing `encode`, `decode`, `convert` across `binary`, `packed`, `flat`,
  `flat-packed`, `canonical`, `text`, and `json`, plus `eval` for schema
  constants and field defaults
- Traversal word budget (8 Mi words) and nesting depth limit (64), matching
  Cap'n C++ reader defaults (`DEFAULT_TRAVERSAL_WORDS` / `DEFAULT_DEPTH_LIMIT`).
  A far hop stays at the current level. The struct reached after the far pointer costs one level.
- CLI goldens under `packages/runtime/test/golden/`: AddressBook encode /
  packed / canonical plus calculator Expression samples
  (`calculator_add_2_3.bin`, `calculator_mul_add.bin`, `calculator_value_5.bin`)
- `capnpc-ts` plugin: framed CGR on stdin/file, typed `.ts` per requested schema
  (layout constants, getters and setters with defaults, const-map enums, union
  `which`, Text/Data setters, shape-aware struct, group, and `List(Struct)`
  initializers, List(Text) via `listGetText`, u64probe-safe `getU64`/`bigint`)

Generated modules cover structs and groups. They cover unions and enums. They cover constants and interfaces. Each list field gets `Len` and `At` readers and the `init`, `getXBuilder`, `set`, `has`, `disown` and `adopt` accessors that C++ 1.6.1 generates, through a `ListBuilder`. Every other pointer field gets `has`, `disown` and `adopt` as well.

`@haozeke/capnp-rpc` is the vat: levels 1 and 3, the level 2 `Persistent`
interface as capnp-C++ has it, with promises, pipelining, Resolve and
embargo, cancellation, streaming flow control and membranes. Incoming
`Join` is echoed as unimplemented, matching capnp-C++ 1.6.1. It runs
against a live capnp-C++ peer in both directions
(`interop/run_rpc_interop.sh`); see [docs/orgmode/rpc.org](docs/orgmode/rpc.org).

## Parity

Feature coverage against the family peers. **partial** means code exists but
is incomplete or not golden-proven across the full matrix; **no** means not
present. Do not treat this table as a green checklist for unbuilt work.

| Feature | capnp-c | capnp-C++ | capnp-fortran | capnp-janet | capnp-ts |
|---------|---------|-----------|---------------|-------------|----------|
| Wire format read (struct/list/far/cap) | yes | yes | yes | yes | **yes** (struct/list/far/double-far/cap; AddressBook + hand fixtures) |
| Stream framing | yes | yes | yes | yes | **yes** (`fromFlat` / `viewFlat` / `serializeToFlat` / `frameSegments`) |
| Packed codec | yes | yes | yes | yes | **yes** (C++ 1.6.1 `0xff` fewer-than-two-zeros heuristic; AddressBook golden) |
| Zero-copy reads from caller buffer | yes | yes | yes | yes | **yes** (`Message.viewFlat`) |
| Traversal and depth limits | no | yes | yes | yes | **yes** (8 Mi words and depth 64. A far hop stays at the current level. The struct reached after the far pointer costs one level.) |
| Schema-evolution reads (defaults past end, list up/downgrade) | partial | yes | yes | yes | **yes** (Void upgrade + Bool refuse per encoding.html; prim/pointer upgrade; composite downgrade; cross-width primitive demotion matrix) |
| Builder / deep copy / orphans | limited | yes | yes | partial | **yes** (multi-seg arena + far/double-far; orphan disown/adopt/dispose; deepCopyPtr) |
| Canonical form | no | yes | yes | yes | **yes** (AddressBook golden matches CLI byte for byte) |
| Code generator (`capnp compile -o`) | yes | yes | yes | yes | **yes** (structs/enums/unions; default-aware getters and setters; struct and `List(Struct)` init helpers) |
| RPC level 1: calls, pipelining, Finish, Release, Resolve, Disembargo, abort | no | yes | yes | yes | **yes** (`@haozeke/capnp-rpc`; live capnp-C++ peer in both directions: pipelining, promise resolution, embargo, release, cancellation, exceptions, broken capabilities, abort) |
| RPC cancellation (`Finish`, `allowCancellation`) | no | yes | not audited | not audited | **yes** (`CallContext.allowCancellation` and `signal`; canceled calls answer `Return.canceled` to free the question table; without opt-in they run to completion, as in C++; checked against C++ both ways) |
| RPC streaming (`-> stream`) | no | yes | not audited | not audited | **yes** (fixed 64 KiB window, or `Transport.getSendBufferSize()` when reported, matching C++ two-party; `AdaptiveStreamWindow` is an explicit `streamWindow` opt-in; serialised server-side calls and break-on-failure, first error kept; checked against C++ both ways) |
| RPC membranes (`capnp/membrane.h`) | no | yes | not audited | not audited | **yes** (`membrane`, `reverseMembrane`, `MembranePolicy`, revocation, redirect, unwrap on return; checked over a C++ peer and C++'s `membrane-test.c++` suite ported) |
| RPC level 2: persistence | no | `Persistent` interface only (no restore) | not audited | not audited | **`Persistent` interface only, as C++** (`savePersistent`, `servePersistent`; no SturdyRef registry, `ObsoleteSave`/`ObsoleteDelete` answered Unimplemented) |
| RPC level 3: three-party handoff | no | no (answers Unimplemented) | not audited | claims yes | **yes, beyond C++** (`Provide` and `Accept` with `Accept.embargo`, over `rpc-threeparty.capnp`; tested between instances of this vat, no C++ peer exists to test against) |
| RPC level 4: `Join` | no | no (answers Unimplemented) | no | claims yes | **no** (echoes `unimplemented`, matching C++ 1.6.1, with or without a `Vat`) |
| RPC tail calls (`sendResultsTo.yourself`) | no | yes | not audited | not audited | **yes** (both directions: sends `sendResultsTo.yourself` + `takeFromOtherQuestion` via `CallContext.tailCall` and promise forwarding, receives and claims them; checked against C++) |
| Interop with pycapnp (decode/encode same schema frames) | n/a | wraps C++ | n/a | n/a | **yes** (AddressBook + calculator; `packages/runtime/test/pycapnp-interop.test.ts`) |

The serialization bar is Cap'n C++ 1.6.1 (`capnp encode` /
`convert binary:packed` / `binary:canonical`) plus the same AddressBook and
calculator Expression samples used by fortran/janet. Goldens are regenerated
by `scripts/gen-sample-fixtures.sh` / `bun run fixtures` and checked in under
`packages/runtime/test/golden/`. The RPC package also runs against a
live capnp-C++ peer over TCP.

In one segment `MessageBuilder` writes the same bytes as c-capnproto for the
same calls, which `interop/run_c_twin.sh` checks with the library itself. The
allocation order is in
[docs/orgmode/architecture.org](docs/orgmode/architecture.org). Across segments
the landing pads of far pointers are in other places; the content and the
canonical form are the same.

## Install

Runtime is pure TypeScript ESM (Node >= 18 or Bun).
This tree is 0.3.0.

### From the npm registry

```console
$ npm install @haozeke/capnp
$ npm install @haozeke/capnp-rpc
$ npm install --save-dev @haozeke/capnpc-ts
```

### In a project

These commands name this tree's release tarballs.
The v0.1.0 release publishes the 3 tarballs, and so does each later release except v0.1.1.
The v0.1.1 release publishes none.

```console
$ npm install https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-0.3.0.tgz
$ npm install https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-rpc-0.3.0.tgz
$ npm install --save-dev https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnpc-ts-0.3.0.tgz
```

The runtime comes first. The 2 other packages depend on it, and npm takes the one that
is there. Other package managers ask the registry for it instead, so give them
its address before you add those 2. Bun reads it in `package.json`:

```json
{
  "overrides": {
    "@haozeke/capnp": "https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-0.3.0.tgz"
  }
}
```

```console
$ bun add https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-0.3.0.tgz
$ bun add https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-rpc-0.3.0.tgz
$ bun add --dev https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnpc-ts-0.3.0.tgz
```

Yarn reads the same entry under the name `resolutions`. pnpm reads it in
`pnpm-workspace.yaml`, and from version 11 on it needs the last line as well,
which lets the dependencies of every package come from an address:

```yaml
overrides:
  "@haozeke/capnp": https://github.com/HaoZeke/capnp-ts/releases/download/v0.3.0/haozeke-capnp-0.3.0.tgz
blockExoticSubdeps: false
```

The tarballs hold compiled ESM and `.d.ts` declarations in `dist/` (built via
`bun run build` / `tsup`) and target Node >= 18 and Bun.

TypeScript consumers importing `@haozeke/capnp-rpc` with `skipLibCheck: false`
need `esnext.disposable` (or `es2025`+) in `tsconfig.json` `compilerOptions.lib`
for `Symbol.dispose`, and `AbortSignal` from `DOM`, `@types/node`, or
`@types/bun`.

### From a GitHub checkout

Clone the repository and build the 3 packages.
Use these commands for this tree.

```console
$ git clone https://github.com/HaoZeke/capnp-ts.git
$ cd capnp-ts
$ bun install
$ bun run build
```

`bun run build` builds `@haozeke/capnp`, then `@haozeke/capnpc-ts`, then `@haozeke/capnp-rpc`.

Pack the 3 packages from the checkout.
`bun pm pack` writes `haozeke-capnp-0.3.0.tgz`, `haozeke-capnpc-ts-0.3.0.tgz`, and `haozeke-capnp-rpc-0.3.0.tgz`.

```console
$ mkdir -p "$HOME/capnp-ts-packs"
$ (cd packages/runtime && bun pm pack --destination "$HOME/capnp-ts-packs")
$ (cd packages/codegen && bun pm pack --destination "$HOME/capnp-ts-packs")
$ (cd packages/rpc && bun pm pack --destination "$HOME/capnp-ts-packs")
```

Install the runtime tarball in another directory.
`npm install` of that tarball inside this checkout fails with `EUNSUPPORTEDPROTOCOL` because the examples depend on `workspace:*`.

```console
$ mkdir -p "$HOME/capnp-ts-app"
$ cd "$HOME/capnp-ts-app"
$ npm install "$HOME/capnp-ts-packs/haozeke-capnp-0.3.0.tgz"
```

`@haozeke/capnpc-ts` and `@haozeke/capnp-rpc` depend on `@haozeke/capnp`.
npm asks the registry for that dependency.
Put the runtime tarball in `overrides` so npm uses your file.
Save this `package.json` in a second directory, and copy the 3 tarballs into `packs/` beside it:

```json
{
  "dependencies": {
    "@haozeke/capnp": "file:packs/haozeke-capnp-0.3.0.tgz",
    "@haozeke/capnp-rpc": "file:packs/haozeke-capnp-rpc-0.3.0.tgz"
  },
  "devDependencies": {
    "@haozeke/capnpc-ts": "file:packs/haozeke-capnpc-ts-0.3.0.tgz"
  },
  "overrides": {
    "@haozeke/capnp": "file:packs/haozeke-capnp-0.3.0.tgz"
  }
}
```

```console
$ mkdir -p "$HOME/capnp-ts-consumer/packs"
$ cp "$HOME/capnp-ts-packs/"*.tgz "$HOME/capnp-ts-consumer/packs/"
$ cd "$HOME/capnp-ts-consumer"
$ npm install
```

### From a checkout

```console
$ bun install
$ bun run build
$ bash scripts/install-capnproto.sh
$ export PATH="$HOME/.local/capnproto-1.6.1/bin:$PATH"
$ bun run test
```

`bun run test` builds `dist/` first (`bun run build`) and runs the core suites
by default (`bun test` at the workspace root also preloads
`scripts/test-preload.ts` when `dist/` is missing).
`bun run test` passes when `PATH` contains that `bin` directory and `PKG_CONFIG_PATH` and `LD_LIBRARY_PATH` are unset.
The pycapnp bidirectional interop
suite requires an explicit local Python environment (the CI job sets this up
and enforces it with `CAPNP_REQUIRE_PYCAPNP=1`):

```console
$ python3 -m venv .venv-pycapnp
$ .venv-pycapnp/bin/pip install --upgrade pip pycapnp
$ .venv-pycapnp/bin/python scripts/pycapnp_interop.py check
$ .venv-pycapnp/bin/python scripts/pycapnp_interop.py write-all
$ CAPNP_REQUIRE_PYCAPNP=1 bun test --timeout 10000 packages/runtime/test/pycapnp-interop.test.ts
```

Toolchain for fixture regen (Cap'n CLI 1.6.*) via [pixi](https://pixi.sh):

```console
$ pixi install
$ pixi run fixtures   # or: bun run fixtures
$ pixi run test
```

Generated modules import `import type { Ptr } from "@haozeke/capnp"`. In this
workspace, Bun resolves that to the runtime package via the workspace link.
They hold only syntax that can be removed, so Bun and Node >= 22.18 run them
without a build step.

## Quick start: AddressBook

Pointer slots use **`getP(index)`** (also aliased as `getp`). Decode the classic
Cap'n sample (Alice / Bob) from a framed golden:

```typescript
import { readFileSync } from "node:fs";
import { Message, PtrKind } from "@haozeke/capnp";

// Person: id @0 :UInt32 (data byte 0); name @1 :Text (ptr 0); email @2 :Text (ptr 1)
// AddressBook: people @0 :List(Person) composite list at root pointer 0
const bytes = new Uint8Array(
  readFileSync("packages/runtime/test/golden/addressbook.bin"),
);
const msg = Message.fromFlat(bytes);
const root = msg.root();
const people = root.getP(0);

if (people.kind !== PtrKind.List) throw new Error("expected people list");
console.log(people.listLen()); // 2

const alice = people.listGetP(0);
console.log(alice.getU32(0)); // 123
console.log(alice.getText(0)); // Alice
console.log(alice.getText(1)); // alice@example.com

const bob = people.listGetP(1);
console.log(bob.getU32(0)); // 456
console.log(bob.getText(0)); // Bob
```

Zero-copy view of a buffer you own (buffer must outlive the message):

```typescript
const view = Message.viewFlat(bytes);
const name = view.root().getP(0).listGetP(0).getText(0); // Alice
```

Build a message with the multi-segment arena (semantic layout, not CLI byte
identity):

```typescript
import { Message, MessageBuilder } from "@haozeke/capnp";

const PERSON_D = 1;
const PERSON_P = 4;

const b = new MessageBuilder();
const book = b.initRoot(0, 1); // AddressBook: 0 data words, 1 pointer
const people = book.initList(0, 2, PERSON_D, PERSON_P);
people.setU32(0, 123);
people.setText(0, "Alice");
people.setText(1, "alice@example.com");
const bob = people.nextElement();
bob.setU32(0, 456);
bob.setText(0, "Bob");
bob.setText(1, "bob@example.com");

const flat = b.toFlat();
const again = Message.fromFlat(flat);
console.log(again.root().getP(0).listGetP(0).getText(0)); // Alice
```

Packed / canonical helpers (whole-buffer):

```typescript
import { pack, unpack, canonicalizeFlat } from "@haozeke/capnp";

const packed = pack(bytes);
const unpacked = unpack(packed); // same bytes as framed input
const canonical = canonicalizeFlat(bytes); // single-segment preorder form
```

`pack()` encodes the buffer it is given. `unpack(pack(x))` is the same
bytes as `x`. An all-zero buffer is a raw word buffer: segment 0 has no
words, so the packed-frame error does not apply. That error stays when a
frame's first segment has a word and a packed zero run runs past the end
of the frame. A packed message with a partial trailing tag yields the first
message. Pass `{ compactFramed: true }` to copy reachable objects into one segment
and then pack that frame. A one-segment frame with a 16000-byte Data field
stays 16024 bytes and 1 segment. Cap'n Proto 1.6.1 `capnp convert binary:packed`
uses a 1024-word first segment, so that blob spills. The tool writes 16040 bytes and 2 segments.
`readPackedFrame(bytes)` and `readPackedMessage(bytes)` read one packed
message as C++ `PackedMessageReader` reads it, and reject the inputs it
rejects. `unpack` stays a raw word decoder.

Dynamic reflection, text format, JSON codec, and `capnp-ts` CLI:

```typescript
import {
  DynamicStruct,
  Message,
  SchemaLoader,
  encodeJson,
  encodeText,
} from "@haozeke/capnp";

const loader = SchemaLoader.fromCgr(cgrBytes);
const bookSchema = loader.resolveStruct("AddressBook");
const book = DynamicStruct.fromMessage(Message.fromFlat(bytes), bookSchema);

console.log(encodeText(book)); // capnp decode format
console.log(encodeJson(book)); // capnp/compat/json.h format
```

```console
$ ./packages/runtime/bin/capnp-ts.mjs decode schema/addressbook.capnp AddressBook < packages/runtime/test/golden/addressbook.bin
$ ./packages/runtime/bin/capnp-ts.mjs convert binary:json schema/addressbook.capnp AddressBook < packages/runtime/test/golden/addressbook.bin
$ ./packages/runtime/bin/capnp-ts.mjs eval schema/dynamic-kitchen.capnp extremeConst.matrix[0][1]
```

Regenerate goldens (needs system `capnp` 1.6.*):

```console
$ ./scripts/gen-sample-fixtures.sh
```

Codegen plugin usage (typed readers and builders): see
[packages/codegen/README.md](packages/codegen/README.md).

From a monorepo checkout (after `bun run build`, with `node` on `PATH`; workspace
installs do not create `node_modules/.bin/capnpc-ts`):

```console
$ capnp compile --src-prefix=. \
    -o./packages/codegen/bin/capnpc-ts.mjs \
    schema/addressbook.capnp
# -> addressbook.ts in cwd (Person get/set, list init, enum const map, which)
```

In a consumer project with `@haozeke/capnpc-ts` installed (`node` and
`node_modules/.bin` on `PATH`, or via a `bun run` script in a Bun-only
environment):

```console
$ PATH="$PWD/node_modules/.bin:$PATH" capnp compile -ots my-schema.capnp
# -> my-schema.ts in cwd
```

## Layout

```
packages/runtime/   @haozeke/capnp wire runtime + golden tests
packages/codegen/   @haozeke/capnpc-ts plugin (typed readers and builders)
packages/rpc/       @haozeke/capnp-rpc vat (levels 1-3, streaming, membranes)
schema/             addressbook, calculator Expression, u64probe, rpc
scripts/            fixture regen and release checks against capnp CLI
interop/            live capnp-C++ 1.6.1 RPC peer + live c-capnproto builder
docs/orgmode/       architecture and RPC notes
examples/           pi-admit-harness (Message.fromFlat Alice/Bob dogfood)
```

## Non-goals (v1 / Tier A)

| Non-goal | Note |
|----------|------|
| RPC inside `@haozeke/capnp` | Stays a separate package, `@haozeke/capnp-rpc`; the runtime does not depend on it |
| Wrapping node-capnp / libcapnp | Pure TS only (Bun strip loaders and extension packs) |
| Cap'n Web | Separate ecosystem |
| Matching *builder* wire bytes across segments | The content and the canonical form are the parity bar there |

## Family

| Tree | Product | Role |
|------|---------|------|
| TypeScript | this repo | Wire runtime + `capnpc-ts` typed code generation |
| Fortran | [capnp-fortran](https://github.com/HaoZeke/capnp-fortran) | Serialization + RPC parity bar |
| Janet | [capnp-janet](https://github.com/HaoZeke/capnp-janet) | Design lessons (`List(Text)` C=6, pack 0xff) |
| C | [c-capnproto](https://github.com/HaoZeke/c-capnproto) | Same builder bytes in one segment (`interop/run_c_twin.sh`); shares `schema/rpc-threeparty.capnp` |
| Spec CLI | Cap'n C++ 1.6.1 `capnp` | encode / packed / canonical oracle |

Shared AddressBook schema id: `@0x9eb32e19f86ee174`.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## Citation and badges

Cite as: Rohit Goswami, *capnp-ts: pure TypeScript Cap'n Proto wire runtime,
capnpc-ts plugin, and RPC vat*, 2026. Machine-readable metadata is in
[`CITATION.cff`](CITATION.cff), and the manual provides self-hosted badge
snippets and machine-readable guides:

- Citing and badges: <https://capnp-ts.rgoswami.me/citing.html>
- Downstream README shield: `https://capnp-ts.rgoswami.me/uses-capnp-ts.svg`
- Manual `llms.txt` integration guide: <https://capnp-ts.rgoswami.me/llms.txt>
- SciMap bearings and badge builder: <https://scimap.rgoswami.me/#repo=capnp-ts> ([badge builder](https://scimap.rgoswami.me/badges#stack=capnp-ts))
- Shared OokCite bibliography record: <https://ookcite.turtletech.us/shared/-ncrROvWhZuA>

```markdown
[![Uses capnp-ts](https://capnp-ts.rgoswami.me/uses-capnp-ts.svg)](https://capnp-ts.rgoswami.me/)
```

## License

MIT. See [LICENSE](LICENSE).

## Ready when

Tier A for this package means:

1. Cap'n CLI goldens (AddressBook packed/canonical) matching byte for byte
2. Calculator Expression serialization decode/eval (add, nested mul)
3. Bidirectional interop with **pycapnp** (decode their frames; they decode our builder frames)
4. Adversarial security fixes on reader/builder (depth, list charge, composite tag)

Still not "full Cap'n C++": not every schema-evolution demotion edge, and
generated list builders cover composite structs rather than every element
kind. RPC is packaged separately as `@haozeke/capnp-rpc`.
