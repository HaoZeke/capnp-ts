Generated code gives each list field the list accessors of Cap'n Proto C++ 1.6.1.
`T_initXs(b, n)` and `T_getXsBuilder(b)` return a `ListBuilder` for primitive, enum, Void, Text, Data, nested, struct, interface and AnyPointer lists.
`T_setXs` takes an array as well as a reader `Ptr`, and `T_hasXs`, `T_disownXs` and `T_adoptXs` are new.
`T_getXsBuilder` copies the schema default before the first write, as C++ does.
`ListBuilder` is exported from `@haozeke/capnp`.
When a schema already uses the name of an added accessor or of `T_Builder`, such as a field `xsBuilder` beside a list field `xs` or a nested enum named `Builder`, the older name stays and the added name takes `_` until it is free, such as `T_getXsBuilder_`.
Generated modules import the runtime types these accessors use as `__capnp_Orphan`, `__capnp_ElemSize` and `__capnp_ListBuilder`, so a schema name cannot shadow them.
