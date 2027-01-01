Generated modules have typed readers beside the getters that return a `Ptr`.
`T_getXsReader` of a list field returns a `ListReader` that opens the list once, as C++ `getXs()` does, so a recovering loop over it reports a mismatch once.
A nested list element is a `ListReader` of its own, and `T_getXsAtReader` returns one element of a nested, capability or AnyPointer list.
A capability element, an interface field or a `Capability` field reads as a `CapabilityReader`, with the checks of C++ `readCapabilityPointer`.
An AnyPointer element or field reads as an `AnyPointerReader`, which reads its target only when it is used, as C++ `AnyPointer::Reader` does.
Its `getAsList` checks the nesting limit for a byte list, as C++ `getAs<List<UInt8>>()` does.
`List(Text)` fields also get `T_getXsBytesReader`.
