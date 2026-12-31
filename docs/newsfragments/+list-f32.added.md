`listGetF32`, `listCopyF32` and `listViewF32` read Float32 lists, as `Ptr` methods and as free functions beside the other list getters.
They follow the rules of the UInt32 getters: a UInt64, Float64 or struct list reads its low-order 32 bits, a narrower list throws the same `SCHEMA` error, and an index past the end returns the default.
`listCopyF32` copies each element as bytes, so a NaN keeps the sign, quiet bit and payload that Cap'n Proto C++ 1.6.1 reads from the wire.
A value returned by `listGetF32` or `listViewF32` is a JavaScript number, so a NaN read that way has the bits the engine keeps: Bun returns its one NaN, and Node keeps the payload and sets the quiet bit.
