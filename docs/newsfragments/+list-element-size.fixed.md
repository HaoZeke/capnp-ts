`Message.root`, `Ptr.getP`, `Ptr.readListPointer` and `Ptr.listGetPointerElement` take an optional `ElemSize` as their last argument and then check the list when it is opened, as `readListPointer` in Cap'n Proto C++ 1.6.1 does.
An empty list of an incompatible encoding opened this way throws `SCHEMA` with the C++ 1.6.1 message, where it read as an empty list before.
`listGetStruct` on a bit list now throws `SCHEMA` with the C++ 1.6.1 message, where it threw `KIND`.
