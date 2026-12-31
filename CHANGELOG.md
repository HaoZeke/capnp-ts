# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Pre-1.0 minor releases may include breaking API changes.

<!-- towncrier release notes start -->

## [0.3.0] - 2026-12-31

Each time is the median CPU time over 13 interleaved rounds, 1 process per round, on 1 pinned core of 1 host.
Node.js and Bun CPU time is user plus system from `process.cpuUsage`.
Cap'n Proto C++ 1.4.0 CPU time is from `clock_gettime(CLOCK_PROCESS_CPUTIME_ID)`.

### Added

- `listViewU8`, `listViewU16`, `listViewU32`, `listViewU64`, `listViewF64` and `listViewBool` return a view of a primitive list with `length` and `get(i)`.
  A view checks the element size and the segment bounds once, when it is made, and `get(i)` checks only the index and that the message keeps the same segment buffer.
  `get` throws `BOUNDS` for any index other than the integers 0 to `length - 1`, and `SEGMENT` when the segment was replaced, detached or shrunk, including a resizable buffer shrunk past the segment.
  A view returns the same values as the `listGet` getter of the same width.
  A null pointer gives an empty view, a struct or capability pointer throws `KIND`, and segment data of a typed array type other than `Uint8Array` throws `SEGMENT`.
  Times are per element, reading 1048576 elements.
  On Node.js 24.24.0, `listViewU32(list).get(i)` takes 4.45 ns, against 15.6 ns for `listGetU32` in 0.2.7 and 11.1 ns now.
  On Bun 1.4.5 it takes 1.10 ns, against 10.3 ns in 0.2.7 and 6.52 ns now.
  Cap'n Proto C++ 1.4.0 takes 0.421 ns.

### Changed

- The primitive list getters `listGetU8`, `listGetU16`, `listGetU32`, `listGetU64`, `listGetF64` and `listGetBool` (standalone exports and `Ptr` methods) compute the element offset directly for a list of their exact element size and an index that is an integer number below the length.
  Every other call runs the same checks as 0.2.7, in the same order, with the same error codes and messages.
  `listGetU64` and `listGetF64` read through a `DataView` that the message keeps for each segment while the segment's data stays the same `Uint8Array`.
  Times are per element, reading 1048576 elements, or 262144 for `listGetU64`.
  On Node.js 24.24.0, `listGetU8` is 1.52 times the speed of 0.2.7 (10.4 ns to 6.89 ns), and `listGetF64` is 1.95 times (21.7 ns to 11.2 ns).
  On Bun 1.4.5, `listGetU32` is 1.59 times the speed of 0.2.7 (10.3 ns to 6.52 ns), `listGetU64` is 1.81 times (34.6 ns to 19.1 ns), and `listGetU8` is 2.43 times (3.81 ns to 1.57 ns).
  A call that takes the general path, such as `listGetU32` on a struct list, takes 0.6 ns more on Node.js (14.7 ns to 15.2 ns).
  Cap'n Proto C++ 1.4.0 reads one `List(UInt32)` element in 0.421 ns on the same core.
- `DynamicListBuilder.set`, `DynamicListBuilder.get` and the integer range checks of `DynamicStructBuilder.set` build their error messages only when the check fails.
  The error codes and messages are the same as in 0.2.7.
  Setting 65536 elements of a `List(Int32)` is 2.40 times the speed of 0.2.7 on Node.js 24.24.0 (165 ns to 68.6 ns per call) and 4.88 times on Bun 1.4.5 (189 ns to 38.6 ns).
  Setting a `UInt32` field is 1.56 times the speed on Node.js 24.24.0 (236 ns to 151 ns) and 2.24 times on Bun 1.4.5 (180 ns to 80.2 ns).

## [0.2.7] - 2026-12-30

### Security

- `canonicalize` charges 1 traversal word for each element of a zero-size struct list or a `List(Void)`, as Cap'n Proto 1.4.0 does.
  A 144-byte message with a list of 536870911 zero-size structs used 21.4 s of CPU in 1 run on Node.js 24.24.0.
  `canonicalize` now rejects it in 2.5 ms, the median of 7 runs.
  CPU time is user plus system from `process.cpuUsage`, on 1 core.
  A 136-byte `List(Void)` of the same length was accepted and is now rejected.
  Struct list padding and far pointer hops are charged in the same order as in Cap'n Proto 1.4.0.
  On 45 crafted messages, `canonicalize` accepts and rejects at the same limit as Cap'n Proto 1.4.0 and stops at the same first bad pointer.
  Of 5000 random messages, Cap'n Proto 1.4.0 accepts 4941, and `canonicalize` needs the same smallest limit for each and writes the same bytes.
  Under a 4096-word limit, `canonicalize` accepts a `List(UInt64)` of 4079 elements in the last pointer slot of the root, where 0.2.6 stopped at 2039.
  `capnp-ts convert binary:canonical`, which has no traversal limit, writes the same bytes as before and skips the walk over zero-size elements.

### Changed

CPU time is user plus system from `process.cpuUsage`, on 1 core of 1 host.
Each ratio compares this version with 0.2.6.
The median of 4 ratios is the mean of the 2 central ratios.
The two times are the median CPU times.

- A primitive list can be copied into a typed array in one call with `listCopyU8`, `listCopyU16`, `listCopyU32`, `listCopyU64`, `listCopyF64`, and `listCopyBool` (standalone exports and `Ptr` methods).
  The per-element getters are unchanged.
  One round copies 20000 Float64 values 12884 times with `listCopyF64`.
  The new bulk copy is 111 times faster than the 0.2.6 per-element getter loop on Node.js 24.24.0 (5519 ms to 49.7 ms).
  On Bun 1.4.5 it is 59.6 times faster (3262 ms to 54.7 ms).
- JSON numbers are written as digits, and the finished text is encoded once.
  On an AddressBook of 3000 people, each round calls the encoder 6 times.
  JSON encoding on Node.js 24.24.0 is 33.3 times faster than 0.2.6 (10394 ms to 312 ms).
  On Bun 1.4.5 it is 2.41 times faster (2062 ms to 819 ms).
- On Node.js, `pack` reads each word as 2 halves, so a full word and an empty word skip the byte loop.
  Bun keeps the byte loop.
  The first 4 inputs are 229424 bytes each, and the unframed list segment is 229416 bytes.
  On Node.js 24.24.0, 28678 zero words are 1.39 times the speed of 0.2.6 (173 ms to 124 ms, 700 calls).
  28678 random full words are 1.41 times that speed (171 ms to 123 ms, 300 calls).
  A mixed buffer is 1.28 times that speed (198 ms to 155 ms, 250 calls).
  A framed Float64 list is 1.26 times that speed (142 ms to 114 ms, 250 calls).
  That list segment (229416 bytes) is 1.27 times that speed (160 ms to 128 ms, 280 calls).
- Text encoding writes each byte of the output once.
  The message is an AddressBook of 3000 people and 522008 bytes.
  Each round calls the encoder 6 times.
  Compact text on Node.js 24.24.0 is 31.7 times faster than 0.2.6 (3680 ms to 111 ms).
  Pretty text on that runtime is 14.9 times faster (6528 ms to 440 ms).
  On Bun 1.4.5 the same compact text is 3.57 times faster (694 ms to 196 ms).
  The pretty text is 2.68 times faster (1305 ms to 483 ms).

### Fixed

- The schema loader checks a non-union field with `nonDiscriminantPos < fields.length`, as in Cap'n Proto 1.6.1.
  A 2-field struct whose discriminant count is 2 used to report a field offset error before the discriminant count error.

### Developer

- The checkout test installs Cap'n Proto 1.4.0 and puts its `bin` directory on `PATH` before `bun run test`.
  `bun run test` passes when `PATH` contains that `bin` directory and `PKG_CONFIG_PATH` and `LD_LIBRARY_PATH` are unset.
- The install sections name the npm registry commands, then the GitHub release tarballs, then the checkout pack commands.
- The manual export runs on Emacs 29.3.
  That Emacs includes Org 9.6.15.
  `org-element-parent-element` arrived in Org 9.7.
  `docs/export.el` supplies that name for this Org, and it compiles `ox-rst` with the Org that is running.
- The release version check reads `codemeta.json`, `towncrier.toml`, the citation records, and the tarball names in the install text.
  `scripts/bump-version.sh` writes that same version.
- The release workflow publishes `@haozeke/capnp`, `@haozeke/capnpc-ts`, and `@haozeke/capnp-rpc` with npm trusted publishing.
  The job uses the GitHub Actions OpenID Connect token and npm 12.2.3.
  The publish command requests provenance.
- The site adds a branded header, a footer, and discovery files.

## [0.2.6] - 2026-12-26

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
