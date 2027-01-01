A field whose type does not resolve, or whose default value does not fit its type, no longer stops `capnp-ts encode`, `decode` and `convert`.
The error is printed, the field reads as `Void` or with no default, and the CLI exits with status 1, as `capnp` 1.6.1 does.
