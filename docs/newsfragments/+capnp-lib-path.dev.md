The checkout test installs Cap'n Proto 1.4.0 and exports `PATH`, `PKG_CONFIG_PATH`, and `LD_LIBRARY_PATH` before `bun run test`.
The rpc tests take the library prefix from `which capnp`.
The echo vat sets `LD_LIBRARY_PATH` from that prefix.
The unix peer sets `PKG_CONFIG_PATH` and `LD_LIBRARY_PATH` from that prefix.
`bun run test` passes when `PATH` contains that `bin` directory and those 2 variables are unset.
