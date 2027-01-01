# Contributing

Thanks for interest in **capnp-ts**. Short path for local development; product
context lives in the root README and `docs/orgmode/architecture.org`.
The manual pages are `docs/orgmode/getting-started.org` and
`docs/orgmode/usage.org`. They also include `docs/orgmode/reference.org`
and `docs/orgmode/parity.org`. `docs/orgmode/contributing.org` is the
contributor page.

## Prerequisites

- [Bun](https://bun.sh/) (tests and workspace scripts) or Node >= 18
- Optional: [pixi](https://pixi.sh/) for the Cap'n Proto 1.6.* CLI used by
  fixture regen
- Optional: system `capnp` on `PATH` for `scripts/gen-sample-fixtures.sh`

## Setup

```console
git clone https://github.com/HaoZeke/capnp-ts.git
cd capnp-ts
bun install
bun run build
bash scripts/install-capnproto.sh
export PATH="$HOME/.local/capnproto-1.6.1/bin:$PATH"
bun run test
```

`bun run test` builds `dist/` first (`bun run build`) and covers the core
runtime/codegen/RPC suites; bare `bun test` at the workspace root also
preloads `scripts/test-preload.ts` when `dist/` is missing. Run `bun run build`
before invoking `./packages/runtime/bin/capnp-ts.mjs` or
`./packages/codegen/bin/capnpc-ts.mjs` directly.
The rpc suite compiles 2 Cap'n Proto 1.6.1 peers.
Those tests take the library prefix from `which capnp`.
The echo vat sets `LD_LIBRARY_PATH` from that prefix.
The unix peer sets `PKG_CONFIG_PATH` and `LD_LIBRARY_PATH` from that prefix.
`bun run test` passes when `PATH` contains that `bin` directory and those 2 variables are unset.
When `capnp` is missing and the echo vat binary is not already built, `packages/rpc/test/unimplemented-echo.test.ts` throws `capnp is not on PATH`.
When `capnp` is missing and the echo vat binary is already built, the echo vat test leaves `LD_LIBRARY_PATH` as it is.
To run the optional
pycapnp bidirectional interop suite locally, provision the venv and fixtures:

```console
python3 -m venv .venv-pycapnp
.venv-pycapnp/bin/pip install --upgrade pip pycapnp
.venv-pycapnp/bin/python scripts/pycapnp_interop.py check
.venv-pycapnp/bin/python scripts/pycapnp_interop.py write-all
CAPNP_REQUIRE_PYCAPNP=1 bun test --timeout 10000 packages/runtime/test/pycapnp-interop.test.ts
```

With pixi (CLI goldens):

```console
pixi install
pixi run fixtures
pixi run test
```

## Layout

`packages/runtime` is `@haozeke/capnp`. `packages/codegen` is
`@haozeke/capnpc-ts`. `packages/rpc` is `@haozeke/capnp-rpc`. Schemas live in
`schema/`. Runnable guide samples live in `examples/guide/`. The C++ peer
lives in `interop/`. Fixture and release scripts live in `scripts/`.

`packages/runtime/src/generated/addressbook.ts` is a hand-written layout shim.
Plugin output is generated when you run `capnp compile`. It is not committed
as the library. Golden frames under `packages/runtime/test/golden/` are
committed and checked with `scripts/gen-sample-fixtures.sh --check` and
`scripts/gen-rpc-frames.sh --check`. The generated modules that the RPC
package, the peer scripts and the example use are checked with
`scripts/gen-bindings.sh --check`; run it without `--check` after a change to
what the plugin writes.

## Documentation site

```console
pixi run -e docs docs
```

That exports `docs/orgmode/*.org` and builds the HTML. After a public export
changes, regenerate `docs/orgmode/reference.org`:

```console
bun scripts/api-reference.ts --write
bun scripts/api-reference.ts --check
```

## Wire changes need golden tests

Any change that touches pointer layout, stream framing, packed encoding,
canonicalization, or field accessors **must** keep the golden suite green:

| Command | Coverage |
| ------- | -------- |
| `bun test --timeout 10000 packages/runtime` | Unit + AddressBook / packed / pointer tests |
| `./scripts/gen-sample-fixtures.sh` | Regenerate CLI goldens (needs `capnp` 1.6.*) |

Prefer asserting against checked-in bytes under
`packages/runtime/test/golden/` (`addressbook.bin`, `.packed.bin`,
`.canonical.bin`) or the encoding.html pack vector. Semantic round-trips are
fine; byte identity is required where the parity table claims it (packed /
canonical against Cap'n C++ 1.6.1).

Do not weaken or skip goldens to paper over a divergence. If the oracle is
wrong, fix the regen script and document why in the commit message.

## Style

- TypeScript strict ESM; follow the existing module layers
  (`kinds`, `endian`, `pointer`, `message`, then codecs)
- Only syntax that can be removed: no parameter properties, no `enum`, no
  `namespace` with values, `import type` for types. Node 22.18 and newer then
  runs the sources as they are; the typecheck reports the rest
- Present-tense comments only (what/why); no temporal "after the fix" notes
- Conventional Commits for subjects: `feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `chore:`, and related types
- Do not commit secrets, machine-local paths, or agent/process narration in
  public commits or source

Builds and review notes may reference internal planning; **public** commits
and source must not attribute AI tooling or carry internal host/path
references.

## Scope

Prefer wire-format, codecs, and `capnpc-ts` work here. Product policy packs
and OMP/Pi extensions belong in downstream trees; keep this library
schema-agnostic beyond sample schemas under `schema/`.

RPC lives in `@haozeke/capnp-rpc`; do not grow RPC into `@haozeke/capnp`
without an explicit product decision.

## Pull requests

1. Branch from current `main`.
2. Keep the diff focused; separate mechanical style from behavior when both
   appear.
3. Describe *what* and *why*; link issues when applicable.
4. Ensure `bun run test` (and any relevant golden regen) pass before review.

## Security

See [SECURITY.md](SECURITY.md) for private vulnerability reporting. Do not
file public issues for unfixed security bugs.

## License

By contributing, you agree that your contributions are licensed under the
project's MIT license (see [LICENSE](LICENSE)).
