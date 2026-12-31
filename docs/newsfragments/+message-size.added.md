`totalSize` and `targetSize` count the words and capabilities a struct, a list or a pointer reaches, as Cap'n Proto C++ 1.6.1 `AnyStruct::Reader::totalSize()`, `AnyList::Reader::totalSize()` and `AnyPointer::Reader::targetSize()` do, and return a `MessageSize` of `wordCount` and `capCount`.
`targetSize(message)` reads the root pointer, and `targetSize(ptr, i)` reads pointer field `i` of a struct or element `i` of a pointer list.
The reads charge the message's traversal budget in the C++ order, `totalSize` gives the counted words back afterwards, and a non-null pointer past the nesting limit throws `Message is too deeply-nested.`.
`DynamicStructReader` and `DynamicStructBuilder` gain `totalSize()`, as C++ `DynamicStruct::Reader::totalSize()` and `DynamicStruct::Builder::totalSize()`.
