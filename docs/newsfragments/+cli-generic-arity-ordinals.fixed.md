`capnp-ts encode`, `decode` and `convert` go on past 2 more schema errors, as `capnp` 1.6.1 does.
A generic type with the wrong number of arguments is used without them.
A struct with a hole in its ordinals lays out its members in the order of their ordinals.
The error is printed and the CLI exits with status 1.
