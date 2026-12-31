`totalSize` and `targetSize` count the words and capabilities a struct, a list or a pointer reaches, as Cap'n Proto C++ 1.6.1 `AnyStruct::Reader::totalSize()`, `AnyList::Reader::totalSize()` and `AnyPointer::Reader::targetSize()` do, and return a `MessageSize` of `wordCount` and `capCount`.
`targetSize(message)` reads the root pointer, and `targetSize(ptr, i)` reads pointer field `i` of a struct or element `i` of a pointer list.
The reads charge the message's traversal budget in the C++ order, `totalSize` gives the counted words back afterwards, and a non-null pointer past the nesting limit throws `Message is too deeply-nested.`.
`DynamicStructReader` and `DynamicStructBuilder` gain `totalSize()`, as C++ `DynamicStruct::Reader::totalSize()` and `DynamicStruct::Builder::totalSize()`.
With `onRecoverable` set, `totalSize` and `targetSize` record a malformed pointer, count nothing for it and go on, as Cap'n Proto C++ 1.6.1 does with a recording `kj::ExceptionCallback`.
The recorded errors carry the C++ text and location, a read over the traversal budget records the limit error before the bounds error, and the counts and the budget left match C++.
`targetSize(message)` throws `Root location out-of-bounds.` when the budget ends at the root pointer, as C++ does.
