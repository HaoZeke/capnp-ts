`SchemaLoader.loadNode` and `loadCgr` now reject a node with the description of the Cap'n Proto C++ 1.6.1 `SchemaLoader` exception, for example `expected ordinal.getExplicit() >= nextOrdinal [3 >= 10]; fields were not ordered by ordinal`.
The text carries the failed condition, its values and the named values C++ adds, such as the field offset and data size of `field offset out-of-bounds` and the type of `generic type parameter must be a pointer type`.
This covers the node checks and the checks of a reload against the loaded node.
The error code stays `SCHEMA`, and the same nodes are rejected.
A reload whose default value changes kind, such as a Text field reloaded as Data, now reports `expected value.which() == replacement.which() [12 == 13]` in place of `default value changed`, as C++ does.
