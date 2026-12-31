`DynamicStruct.Builder.get` and `DynamicList.Builder.get` now open a Struct, Text, Data or Interface field or element with the checks of Cap'n Proto C++ 1.6.1.
A list or capability pointer in a struct field throws `KIND` with the C++ text `expected oldRef->kind() == WirePointer::STRUCT [1 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointer was expected.` (`[3 == 0]` for a capability) in place of `slot is not a struct`.
A Text or Data field or element that holds a struct, a capability or a list of another element size throws the C++ `getText{Field,Element}()` or `getData{Field,Element}()` error, and a Text without its NUL throws the C++ `Text blob missing NUL terminator.` error.
A null Text or Data field with a default now gets a copy of the default written into the message, as C++ does.
A non-capability pointer in an Interface field or element throws `Schema mismatch: Message contains non-capability pointer where capability pointer was expected.` from the builder and the reader.
`DynamicStruct.Builder.disown` and `DynamicList.Builder.disown` now call `get` first for every pointer type, so these pointers throw and stay in place where `disown` used to succeed.
A null Text, Data or Interface orphan now reads as an empty Text, an empty Data or a null capability.
