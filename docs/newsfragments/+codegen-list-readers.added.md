Generated code gives every list field `T_getXsLen(ptr)` and `T_getXsAt(ptr, i)`, like `getXs().size()` and `getXs()[i]` of Cap'n Proto C++ 1.6.1.
Before, only struct, nested, interface and Text lists had them.
`T_getXsAt` returns a number, a bigint for a 64-bit integer, a boolean, `undefined` for Void, the enum value, or a copy of the bytes for Data.
`T_getXs(ptr)` still returns the list as a `Ptr`.
