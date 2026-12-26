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

**Out of scope (unless trivially fixed):** issues only in unreleased
experimental branches; misconfiguration of peer applications; third-party
schema plugins unrelated to `capnpc-ts`.

## Security boundary

This library parses Cap'n Proto messages. Treat every network or IPC buffer
as hostile. A crafted message can attempt large allocations, deep pointer
graphs, or RPC method invocations exposed by the application.

Defensive defaults match Cap'n C++ readers, not a trust-the-peer model:

- Traversal limit: 8 Mi words (`DEFAULT_TRAVERSAL_WORDS`)
- Nesting depth limit: 64 (`DEFAULT_DEPTH_LIMIT`). The root is depth 0.
  A far hop stays at the current level. The struct reached after the far pointer costs one level.
  A struct child and a list child use the next level.
- Text messages count parentheses and brackets together and stop at 64, as in
  Cap'n Proto 1.6.1. Sixty-four empty parentheses still decode. A value inside
  64 parentheses is `64-64: Parse error.` Sixty-four brackets into AddressBook
  fail with `expected expression.isTuple(); Input does not contain a struct.`
  One more parenthesis or bracket is `64-64: Parse error.`
- Segment count cap (`MAX_SEGMENTS`)
- Bounds, kind, depth, framing, and pack failures surface as `CapnpError`

Do not raise limits without a concrete need. Zero-copy views
(`Message.viewFlat`) require the caller buffer to outlive the message view.
Do not feed untrusted Cap'n streams into production without keeping those
limits in place.

Generated code from `capnpc-ts` relies on the same runtime checks; untrusted
input is still untrusted after codegen.
