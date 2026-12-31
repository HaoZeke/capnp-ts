`writeText`, `writeTextBytes` and `writeData` are exported from `@haozeke/capnp`.
Each takes a `BuilderPointer` slot, so a List(Text) or List(Data) can be built with `StructBuilder.initPointerList(i, n)` and one call per element on `list.add(k)`.
A List(Text) built this way gives the same frame as `capnp encode` of Cap'n Proto C++ 1.6.1 in one segment, and the same canonical bytes from many segments.
