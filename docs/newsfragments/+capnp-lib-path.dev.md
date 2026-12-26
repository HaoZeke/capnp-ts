The checkout test installs Cap'n Proto 1.4.0 and puts its `bin` directory on `PATH` before `bun run test`.
`bun run test` passes when `PATH` contains that `bin` directory and `PKG_CONFIG_PATH` and `LD_LIBRARY_PATH` are unset.
