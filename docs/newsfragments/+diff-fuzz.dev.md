CI has a differential fuzz job that compares the built packages with Cap'n Proto 1.6.1 on seeded input.
It reads packed streams with the packed message reader, canonicalizes messages with large, shared and deeply nested lists, and runs `capnp-ts` and `capnp` with the same arguments.
`bun run diff-fuzz` runs it locally, and the `FUZZ_*` variables in `scripts/diff-fuzz/run.mjs` set the seed and the case counts.
