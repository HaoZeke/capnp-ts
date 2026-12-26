# Security Policy

## Supported versions

Security fixes land on `main` first and are published in semantic-versioned
release tags (`v0.2.x`).

| Version | Supported |
| ------- | --------- |
| 0.2.x / `main` | yes (fixes land here first) |

## Reporting a vulnerability

Do **not** open a public GitHub issue for unfixed wire-parser crashes,
traversal-limit bypasses, or other security bugs.

1. Email the maintainer privately: **rgoswami@ieee.org**, **or**
2. Use GitHub **Security Advisories** / private vulnerability reporting if
   enabled for this repository.

Include: affected commit or tag, runtime (Node/Bun version), a minimal
reproducer when one is available, and impact assessment.

We aim to acknowledge reports promptly and coordinate disclosure once a fix
is tagged.

## Scope

**In scope:** decoding of Cap'n Proto messages (stream framing, pointer
graphs, packed and canonical codecs), `capnpc-ts`, and `@haozeke/capnp-rpc`.

**Out of scope:** an issue that appears only on an unreleased experimental
branch, misconfiguration of a peer application, and a schema plugin other
than `capnpc-ts`.

## Security boundary

This library parses Cap'n Proto messages. Treat every network or IPC buffer
as hostile. A crafted message can attempt large allocations, deep pointer
graphs, or RPC method invocations exposed by the application.

Defensive defaults match Cap'n C++ readers:

- Traversal limit: 8 Mi words (`DEFAULT_TRAVERSAL_WORDS`)
- Nesting depth limit: 64 (`DEFAULT_DEPTH_LIMIT`). The root is depth 0.
  A far hop stays at the current level. The struct reached after the far pointer costs one level.
  A struct child and a list child use the next level.
- JSON nesting limit: 64 (`JsonCodecOptions.maxNestingDepth`, default `DEFAULT_DEPTH_LIMIT`).
  Depth 65 throws `CapnpError` code `DEPTH` with message `JSON message nested too deeply`.
- Text lexer nesting. In 0.2.5 `decodeText` does not apply `DEFAULT_DEPTH_LIMIT`.
  From 0.2.6 the text lexer rejects depth past 64.
  64 empty () decode.
  A value inside 64 parentheses is a parse error, `64-64: Parse error.`
  64 [] into AddressBook fail with `expected expression.isTuple(); Input does not contain a struct.`
- Segment count cap (`MAX_SEGMENTS`)
- Bounds, kind, depth, framing, and pack failures surface as `CapnpError`

Keep the default limits unless a measured workload needs a higher cap.
`Message.viewFlat` requires the caller buffer to outlive the message view.
When the bytes come from the network or from another process, leave those
limits at the defaults.

Generated code from `capnpc-ts` relies on the same runtime checks; untrusted
input is still untrusted after codegen.
