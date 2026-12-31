The reference is now Cap'n Proto C++ 1.6.1.
CI, the release workflow and `scripts/install-capnproto.sh` build 1.6.1, and `pixi.toml` pins the 1.6 line.
The code generator requests under test are regenerated with `capnp` 1.6.1, which changes only `capnpVersion`.
The live C++ oracle tests run against 1.6.1.
New tests pin the 1.6.1 `List(Text)` builder over a list of structs and the 1.6.1 schema loader error for a field name that is not text.
The parity page lists the upstream changes from 1.4.0 to 1.6.1 and how each applies.
