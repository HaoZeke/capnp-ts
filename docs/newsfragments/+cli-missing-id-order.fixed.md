`capnp-ts encode`, `decode` and `convert` print the missing ID error of the schema file first, as `capnp` 1.6.1 does.
They no longer print it after a parse error in that file, where `capnp` does not report it.
