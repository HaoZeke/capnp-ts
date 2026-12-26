The checkout test installs Cap'n Proto 1.4.0 and exports `PATH`, `PKG_CONFIG_PATH`, and `LD_LIBRARY_PATH` before `bun run test`.
Without those 2 library variables the rpc peer does not start, and `bun run test` exits 1.
