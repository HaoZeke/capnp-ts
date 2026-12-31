`DynamicListReader.get` of a `List(AnyPointer)` element no longer follows the pointer, as `List<AnyPointer>::Reader` in Cap'n Proto C++ 1.6.1 does not.
A far pointer to an unknown segment, an out-of-bounds struct, a list past the traversal limit or a struct past the nesting limit now gives an AnyPointer value where the read threw before, and the error comes from `asAnyPointer` or from a read of the value, as for an AnyPointer field.
`getPointerType` of such a value reports a far pointer error with `Message.onRecoverable` set and reads as null.
`Ptr.pointerTypeP` now gives the kind of an element of a pointer list or of pointer 0 of a struct list element, and `targetSize(list, index)` now reads a struct list as `List<AnyPointer>`, where both threw or returned null before.
