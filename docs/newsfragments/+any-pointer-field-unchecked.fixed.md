`DynamicStructReader.get` of an AnyPointer field no longer follows the pointer, as `DynamicStruct::Reader::get` in Cap'n Proto C++ 1.6.1 does not.
A list or struct pointer past the end of its segment, directly or behind a far pointer, now gives an AnyPointer value where the read threw `BOUNDS` before, with or without `Message.onRecoverable`.
The new `DynamicValueReader.getPointerType` gives the kind of the value like C++ `AnyPointer::Reader::getPointerType`: far pointers are followed but the target is not read.
`asAnyPointer` follows the pointer and throws the C++ bounds error then, as a strict C++ `getAs` does.
`Ptr.pointerTypeP` gives the kind of a pointer slot the same way.
