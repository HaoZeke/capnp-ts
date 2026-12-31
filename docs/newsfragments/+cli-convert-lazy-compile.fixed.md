`capnp-ts encode`, `decode` and `convert` now compile a `.capnp` schema as `capnp` 1.6.1 does: errors in declarations the root type does not use are not reported.
A schema file without an ID is reported, the input is still converted and the exit status is 1.
Before, both cases stopped with the compile error and wrote nothing.
