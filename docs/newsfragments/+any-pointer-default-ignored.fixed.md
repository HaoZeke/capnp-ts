`DynamicStructReader.get` and `DynamicStructBuilder.get` of a null AnyPointer field now read the null slot and ignore a default of the AnyPointer kind, as `DynamicStruct::Reader::get` and `Builder::get` in Cap'n Proto C++ 1.6.1 do.
Before, the reader returned the default.
`capnp compile` does not write such a default, so only a hand-made schema node shows the change.
