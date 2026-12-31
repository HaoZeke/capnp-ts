`capnp-ts encode`, `decode` and `convert` no longer stop at a field whose generic argument fails to compile, or at a field type with 2 errors.
As in `capnp` 1.6.1, the field keeps the generic type without its arguments, every error is printed and the CLI exits with status 1.
