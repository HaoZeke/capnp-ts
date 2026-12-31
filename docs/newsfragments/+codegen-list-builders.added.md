Generated code gives each list field the list accessors of Cap'n Proto C++ 1.6.1.
`T_initXs(b, n)` and `T_getXsBuilder(b)` return a `ListBuilder` for primitive, enum, Void, Text, Data, nested, struct, interface and AnyPointer lists.
`T_setXs` takes an array as well as a reader `Ptr`, and `T_hasXs`, `T_disownXs` and `T_adoptXs` are new.
`T_getXsBuilder` copies the schema default before the first write, as C++ does.
`ListBuilder` is exported from `@haozeke/capnp`.
