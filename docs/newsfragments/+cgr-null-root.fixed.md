`SchemaLoader.loadCgr` and `SchemaLoader.fromCgr` read a request whose root pointer is null as an empty `CodeGeneratorRequest` and load 0 nodes, as Cap'n Proto C++ 1.6.1 `getRoot<CodeGeneratorRequest>` does.
They threw `KIND` with `CodeGeneratorRequest root is not a struct` before.
`capnp-ts eval` on such a request now reports `'<name>' is not defined.`, as `capnp eval` does for a name it cannot find, in place of `no file scope loaded for eval`; `encode`, `decode` and `convert` report `'<name>' is not defined`.
