# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Pre-1.0 minor releases may include breaking API changes.

<!-- towncrier release notes start -->

## [0.2.6] - 2026-12-26

### Changed

- Text encoding writes each byte of the output once. The named protocol is
  large, encode only, with pack, text, and JSON in 1 process, 21 samples,
  4 paired rounds, and 1 core. The median of 4 ratios is the mean of the 2
  central ratios. 1 run of that protocol measured Node text at 44.88 times,
  and those rounds were 53.46, 36.29, 24.74, and 60.00 times. It measured
  Bun text at 2.10 times, and those rounds were 2.32, 1.88, 4.01, and 1.61
  times. A later host can fall outside those runs. The text of that
  large mixed message is unchanged.
- JSON numbers are written as digits, and the finished text is encoded once.
  On that same process, 1 run measured Node JSON at 37.79 times, and those
  rounds were 43.31, 25.73, 39.24, and 36.35 times. It measured Bun JSON at
  5.80 times, and those rounds were 5.49, 4.32, 6.25, and 6.11 times.
  JSON alone on 1 host measured 32.24 times on Node, and those rounds were
  31.03, 31.41, 35.70, and 33.08 times. It measured 5.05 times on Bun, and
  those rounds were 4.82, 5.34, 5.28, and 4.33 times. Text and JSON without
  pack on that host measured 31.55 times on Node, and those rounds were
  32.32, 30.78, 38.28, and 26.19 times. It measured 6.31 times on Bun, and
  those rounds were 6.27, 8.13, 5.59, and 6.35 times. A later host can fall
  outside those runs. The bytes match Cap'n Proto 1.4.0.
- A primitive list can be copied into a typed array in one call. The
  per-element getters are unchanged.
- On Node, `pack` reads each word as 2 halves, so a full word and an
  empty word skip the byte loop. On that same protocol, 1 run measured the
  7 large Node medians at scalars 1.36 times, structs 1.29 times, prims
  1.32 times, texts 1.38 times, text 1.26 times, data 1.50 times, and mixed
  1.58 times. 1 later run measured scalars at 1.421 times, and those rounds
  were 1.345, 1.439, 1.458, and 1.403 times. It measured structs at 1.515
  times, and those rounds were 1.476, 1.523, 1.573, and 1.507 times. It
  measured prims at 1.315 times, and those rounds were 0.900, 1.365, 1.290,
  and 1.340 times. It measured texts at 1.298 times, and those rounds were
  1.113, 1.338, 1.321, and 1.275 times. It measured text at 1.335 times,
  and those rounds were 1.469, 1.087, 1.201, and 1.566 times. It measured
  data at 1.580 times, and those rounds were 2.041, 1.526, 1.324, and 1.634
  times. It measured mixed at 1.733 times, and those rounds were 1.595,
  1.794, 1.705, and 1.760 times. 1 of those rounds, prims at 0.900 times,
  is below 1. Bun keeps the byte loop. On the first run the 229424 byte
  struct list on Bun had a median of 0.273 ms, and the 4 rounds were 0.242,
  0.304, 0.171, and 0.325 ms. On the later run that struct list had a
  median of 0.168263 ms, and the 4 rounds were 0.1655, 0.1710, 0.1642, and
  0.1761 ms. 1 other run measured that struct list at 0.185 ms, and the 4
  rounds were 0.194, 0.183, 0.187, and 0.177 ms. A later host can fall
  outside those runs. The bytes match Cap'n Proto 1.4.0.

### Fixed

- Pretty text breaks a line when a field or enumerant name contains a newline
  after a non-ASCII character. That newline used to leave the field inline.
- A strided Float64 list copy keeps the wire NaN payload. The copy used to
  assign through a JavaScript number, which replaces that payload with the
  canonical NaN.

### Security

- A text message follows the Cap'n Proto 1.6.1 nesting limit. Sixty-four
  empty parentheses still decode. A value inside 64 parentheses is
  `64-64: Parse error.` Sixty-four brackets into AddressBook fail with
  `expected expression.isTuple(); Input does not contain a struct.`, the
  same text as Cap'n Proto 1.6.1. One more parenthesis or bracket is
  `64-64: Parse error.`, including a message of 100000 parentheses.
  Parentheses and brackets share one counter.
- The schema loader measures a field offset and a union discriminant without
  truncating the product to 32 bits. A `UInt32` at offset `0x08000000` in a
  one-word struct is rejected, as in Cap'n Proto 1.6.1.
- A group field is accepted only when its type is a group scoped to that
  struct. A placeholder a dependency has already read is fully loaded, so it
  is not exempt. A lazy placeholder records that scope on its encoded node,
  and the struct that claims it grows to the placeholder's size. The size of
  a nested group is applied to the struct that allocates it, so the outer
  struct grows as it does in Cap'n Proto 1.6.1.


## [0.2.5] - 2026-12-25

### Changed

- Reading a message is three to five times as fast as in 0.2.4, and writing one
  three to six times. The reader and the builder no longer allocate a `bigint` for
  every pointer, a view for every number and a decoder for every text.
- `pack` is about seven times as fast as in 0.2.4, and `unpack` more than twenty
  times. The bytes, the errors and the limits are the same.

### Fixed

- A list reader drops the fraction of an index. `listGetStruct(1.5)`, which a
  binary search can ask for, used to begin in the middle of an element.
- A loop over an element reader of a generated module, such as
  `AddressBook_getPeopleAt(book, i)`, no longer runs into the traversal limit on a
  long list. Every call used to count the words of the whole list again, so the
  address book of the examples ended with `TRAVERSAL` at about 1300 people. A
  reader now holds on to a list that it has followed. The generated modules stay
  the same.
- A struct reader treats a negative offset or pointer index like one past the end
  of the struct, and returns the default. It used to read what lies in front of
  the section.
- `listGetU8` and the other number getters spend no nesting level on a list with
  wider elements, as in Cap'n Proto C++.
- `unpack` with `maxWords: Infinity` checks the frame of the first message, as it
  does with every other limit.


## [0.2.4] - 2026-12-25

### Developer

- CI checks the whole history for files at or above 1M.
- The hook that looks for file names that differ only in case is the one built into `prek`, so it downloads nothing.
- The manual links each chapter to its Org source. Getting started gives the commands and expected output for both message examples.


## [0.2.3] - 2026-12-23

### Developer

- The README says how Yarn and pnpm install the packages from the tarballs of a release.


## [0.2.2] - 2026-12-23

### Fixed

- The install commands of the documents work: they named packages that are not on the npm registry, and now name the tarballs of the release, for npm and for Bun. The release workflow runs them in empty projects.


## [0.2.1] - 2026-12-23

### Developer

- CI compares `MessageBuilder` with the builder of c-capnproto. In one segment both write the same bytes for the same calls. Across segments the canonical form is the same, and each side reads the bytes of the other. The architecture page of the manual has the allocation order.


## [0.2.0] - 2026-12-23

### Added

- Node 22.18 and newer runs the modules that `capnpc-ts` writes as they are, without a build step. The generated client classes declare and assign their fields; before, they used parameter properties, which Node refuses. The sources of the three packages follow the same rule.

### Developer

- The release workflow can be started by hand to rehearse a release without publishing it. It finds the Cap'n Proto libraries when the tests start the C++ peer, and the version bump also writes the status line of the README.
- `scripts/gen-bindings.sh` rewrites the generated modules that are kept in the repository, and CI fails when one of them differs from what `capnpc-ts` writes.


## [0.1.2] - 2026-12-16

### Developer

- Document install and the wire API in the manual. The same pages cover codecs and RPC. They also cover Cap'n Proto 1.4.0.
- The parity table now states that the unsigned list getters return wire bits and that the remaining parity claims have tests.
- codespell ignores afterAll, caf and thi, which are identifiers and hex, not misspellings.

### Fixed

- Struct data setters store a field when its bytes lie inside the data section and inside the live segment. A store past the data section leaves the segment unchanged when those bytes still sit in the segment. That includes a value that straddles the end of the section, and a bit index at or above 2^32 whose byte is still inside the segment. A store throws BOUNDS only when its bytes fall past the live segment. A read past the data section returns the default. A bool read at a bit index at or above 2^31 takes the full byte quotient. Cap'n Proto 1.4.0 setDataField<uint32_t> writes element 2 over the pointer word and element 4 over the next object.


## [0.1.1] - 2026-12-08

### Breaking

- An RpcConnection echoes Join as unimplemented whether or not it was given a Vat, matching Cap'n Proto C++ 1.4.0. Incoming Join is no longer answered with JoinResult. sendJoin still sends Join. A C++ 1.4.0 peer answers that Join with Unimplemented and keeps serving; this vat aborts when the echo comes back, because an echoed Join is a required message it does not implement.

### Added

- Orphan.dispose() zeros an orphan that was never adopted, the way Cap'n Proto C++ 1.4.0 does when an orphan is dropped. It zeros the object body and its children. It zeros far landing pads. It releases a capability the orphan holds. A second dispose() after one that returned does nothing. When dispose() throws, the orphan stays alive and isNull stays false. dispose() after adopt() leaves the adopted object in place.

### Developer

- Add towncrier news fragments, cocogitto release config, release workflows, labels and issue and PR templates.
- Removed `myst-parser` from Sphinx documentation configuration and updated GitHub Actions artifact pins.
- The sendJoin comment now says a Cap'n Proto 1.4.0 peer echoes Unimplemented and stays connected, and that this vat fails the question and aborts when that echo arrives.

### Fixed

- A struct-list upgrade that exceeds the segment cap throws and leaves the message bytes unchanged.
- Adopting an orphan checks that it belongs to this message before the destination slot is touched, so a null orphan taken from another message leaves an occupied struct, list, or far pointer in place. A null orphan with no builder, and an orphan from this message, still replace the slot and zero the object that was there. Adopting a far pointer copies that pointer, so the landing pad already in the message stays in place, including when that pad is the zero word. Setting a struct or list from another message over a full segment writes the far landing pad in the word before the new object. A copy that must stay in one segment grows that segment. A null orphan taken from another message does not keep that message alive.
- An unknown method on the generated dispatch raises an 'unimplemented' RPC error, as Cap'n Proto C++ does.
- Clearing a live pointer now zeros the object it pointed at, including a far pointer's landing pad, and writing a new text or struct over a live pointer drops the previous bytes. A copied capability is stored under the index the destination cap table assigns, so a live source index of 2 and a live source index of 2000000 are both written as index 0 when that table is empty, and the text they replace is dropped. Adopting a capability leaves its wire index unchanged. Copying one whose source table is missing, empty, or has an empty slot throws and leaves the destination unchanged, and clearing or replacing a capability throws only when its index is outside the builder cap table, whether or not adopt stored the word.
- Clearing or replacing a pointer now follows Cap'n Proto 1.4.0 when the target is malformed. A struct, list, composite, far pointer, or double-far pointer that fits in its segment is zeroed, including an object reached through an in-bounds pointer. A zero-size body before or past its segment leaves that body unchanged, and the clear zeros the pointer word. The clear stops with the pointer word unchanged for a nonzero body outside its segment, a bad far segment id, or a non-struct composite tag. The clear stops with the pointer word unchanged for an unexpected or unknown far tag, a partial double-far pad, a list too big for a segment, or a capability index past the cap table. Bytes already written stay, including a nested object zeroed before the failing access, and match Cap'n Proto 1.4.0.
- Schema reloads keep upgrade direction, float-default bits, and placeholder nodes, and a rejected load leaves the loader unchanged.
- Struct and list reads, including schema defaults, now spend one nesting level, matching Cap'n Proto C++ 1.4.0. Text and Data do not. A composite list element spends a level only when that element is itself a struct or list, and a null whose default is also null does not spend one.
- Upgrading a struct list in place now clears the old list body and its far landing pad, so a wider element size leaves the same segment bytes as Cap'n Proto 1.4.0.
- `$Json.base64` and `$Json.hex` Data fields accept a null, boolean, or number and decode it as empty data, matching a release build of Cap'n Proto 1.4.0. A JSON list or object on those fields is still rejected by the library. `convert` reports that text-pointer mismatch, writes empty data for the field, and keeps the rest of the struct.


## [0.1.0] - 2026-11-22

First release of the pure TypeScript ESM Cap'n Proto family for Node >= 18
and Bun: `@haozeke/capnp`, `@haozeke/capnpc-ts`, and `@haozeke/capnp-rpc`.

### Added

- **Wire runtime (`@haozeke/capnp`)**:
  - Stream-framed message reader (`Message.fromFlat`), zero-copy buffer view
    (`Message.viewFlat`), and stream serializer (`serializeToFlat`,
    `frameSegments`).
  - Multi-segment `MessageBuilder` supporting far and double-far pointers,
    schema-default XOR on scalar getters and setters, same-message orphans
    (`disown` / `adopt`), and cross-message `deepCopyPtr`.
  - Schema-evolution list upgrade and downgrade views, plus Cap'n Proto C++
    default reader limits (8 Mi-word traversal budget and 64-level nesting
    depth).
- **Packing and canonical form**:
  - Packed wire codec (`pack` / `unpack`, with optional `compactFramed`
    multi-segment compaction) matching Cap'n Proto C++ 1.4.0 output
    byte-for-byte.
  - Single-segment preorder canonicalization (`canonicalize` /
    `canonicalizeFlat`) matching `capnp convert binary:canonical`
    byte-for-byte.
- **Dynamic codecs and CLI**:
  - Runtime schema reflection (`SchemaLoader`, `StructSchema`, `EnumSchema`,
    `InterfaceSchema`, `ConstSchema`, `AnnotationSchema`, `ListSchema`, generic
    `Brand` substitution) and dynamic values (`DynamicStruct`, `DynamicList`,
    `DynamicEnum`, `DynamicCapability`, `DynamicOrphan`).
  - Cap'n Proto text codec (`TextCodec`, `encodeText`, `decodeText`,
    `prettyPrint`, `stringify`) matching `capnp encode` and `capnp decode`
    formatting and malformed-input recovery.
  - Cap'n Proto compat JSON codec (`JsonCodec`, `encodeJson`, `decodeJson`,
    `splitJsonMessages`) matching `capnp/compat/json.h` defaults and `$Json`
    annotations (`name`, `flatten`, `discriminator`, `hex`, `base64`).
  - `capnp-ts` CLI (`@haozeke/capnp/cli`) implementing `encode`, `decode`,
    `convert`, and `eval` across `binary`, `packed`, `flat`, `flat-packed`,
    `canonical`, `text`, and `json`.
- **Schema code generator (`@haozeke/capnpc-ts`)**:
  - `capnp compile -o` plugin (`capnpc-ts`, running under Node >= 18 directly,
    or Bun via bun run / bunx) reading framed `CodeGeneratorRequest` streams
    and emitting typed ESM `.ts` modules: struct layout constants,
    default-aware getters and setters, Text/Data defaults, const-map enums,
    union `which()` and setters, `UInt64`/`Int64` as `bigint`, struct, group,
    and `List(Struct)` initializers, generic interfaces, and typed RPC
    interface metadata.
- **RPC vat (`@haozeke/capnp-rpc`)**:
  - Level 1: capability-based `Vat` and `RpcConnection` with explicit reference
    counting, `Client` and `RpcPromise`, promise pipelining, bidirectional
    `Resolve` and `Disembargo`, call cancellation (`Finish`,
    `allowCancellation`, `CallContext.signal`), outgoing and incoming tail
    calls (`CallContext.tailCall`), abort and disconnect handling, streaming
    flow control (fixed 64 KiB or transport send-buffer window, plus opt-in
    `AdaptiveStreamWindow`), and membranes (`membrane`, `reverseMembrane`,
    `MembranePolicy`, `RevocablePolicy`, ported from `capnp/membrane.h`).
  - Level 2: `Persistent` interface (`savePersistent`, `servePersistent`),
    matching Cap'n Proto C++.
  - Level 3: three-party handoff (`Provide`, `Accept` with embargo,
    `thirdPartyHosted` introductions over `schema/rpc-threeparty.capnp`)
    across vats.
  - Level 4: two-party `Join` (`sendJoin` and answer handling).
- **Interop with Cap'n Proto C++ 1.4.0**:
  - Byte-identical AddressBook golden fixtures (framed, packed, canonical) and
    calculator Expression fixtures checked against the `capnp` 1.4.0 CLI.
  - Differential CLI, text, JSON, and list-evolution tests against Cap'n Proto
    1.4.0, plus bidirectional `pycapnp` interop tests.
  - Live bidirectional TCP RPC interop against a Cap'n Proto C++ 1.4.0 peer
    (`interop/rpc_peer.c++`, `interop/run_rpc_interop.sh`) covering lifecycle,
    promises, embargoes, cancellation, streaming, membranes, and persistence.

### Known limits

- Cross-width list demotion edges beyond the covered upgrade/downgrade suite.
- Generated primitive/pointer-list element builders (composite `List(Struct)`
  and group initializers are supported).
- Level 2 covers the `Persistent` interface without a built-in SturdyRef
  registry; levels 3 and 4 are verified between TypeScript vats because
  Cap'n Proto C++ leaves them unimplemented.
- Live `c-capnproto` twin interop (`interop/emit_c_twin.c` is an offline sketch;
  live RPC interop runs against Cap'n Proto C++ 1.4.0).

[0.1.0]: https://github.com/HaoZeke/capnp-ts/releases/tag/v0.1.0
