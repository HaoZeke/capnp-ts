`DynamicStruct.Builder.get` and `DynamicList.Builder.get` now check an existing list against the element type when they open it for writing, as `getWritableListPointer` in Cap'n Proto C++ 1.6.1 does.
A list of bytes or wider opened as `List(Bool)` now throws `SCHEMA` instead of writing bits into the first byte of each element, and a bit list opened as `List(Void)` throws as well.
Lists that are too narrow for the element type throw `SCHEMA` at open instead of at the first write, with the C++ 1.6.1 message.
A bit list opened as a struct list now throws `SCHEMA` with the C++ 1.6.1 message, where it threw `KIND` before.
