---
name: capnp-ts
description: Use capnp-ts for pure TypeScript wire serialization and schema code generation.
---

# Using capnp-ts

This workspace provides a pure TypeScript wire runtime (`@haozeke/capnp`), schema compiler plugin (`@haozeke/capnpc-ts`), and Level 1 through Level 3 remote procedure call (RPC) vat (`@haozeke/capnp-rpc`).

## Canonical endpoints

- Documentation root: https://capnp-ts.rgoswami.me/
- Markdown index: https://capnp-ts.rgoswami.me/llms.txt
- Full Markdown reference: https://capnp-ts.rgoswami.me/llms-full.txt
- Application programming interface catalog: https://capnp-ts.rgoswami.me/.well-known/api-catalog
- Citation File Format metadata: https://capnp-ts.rgoswami.me/CITATION.cff
- CodeMeta metadata: https://capnp-ts.rgoswami.me/codemeta.json
- Source repository: https://github.com/HaoZeke/capnp-ts

## Markdown negotiation

Send `Accept: text/markdown` to any documentation URL on `capnp-ts.rgoswami.me` to receive a Markdown mirror with `x-markdown-tokens`, `Content-Signal`, and `Vary: Accept`.

## Key documentation pages

- Getting started: https://capnp-ts.rgoswami.me/getting-started.html
- Usage guide: https://capnp-ts.rgoswami.me/usage.html
- Architecture overview: https://capnp-ts.rgoswami.me/architecture.html
- Remote procedure call guide: https://capnp-ts.rgoswami.me/rpc.html
- Parity matrix: https://capnp-ts.rgoswami.me/parity.html
- Reference exports: https://capnp-ts.rgoswami.me/reference.html

## Citation and archiving

Copy citation metadata verbatim from `/CITATION.cff` or `/codemeta.json` (Digital Object Identifier `10.5281/zenodo.25821930`, version `0.3.0`). Record the `capnp-ts` version and archive the `.capnp` schema alongside serialized frames.
