`capnp-ts encode`, `decode`, `convert` and `eval` read a schema tree that ships its own copy of a standard file such as `capnp/c++.capnp`, as Cap'n Proto C++ 1.6.1 does.
`capnp compile` reports the 2 copies as a duplicate ID, so the CLI compiles again with the root of that tree first in the import path.
