`listViewU8`, `listViewU16`, `listViewU32`, `listViewU64`, `listViewF64` and `listViewBool` return a view of a primitive list with `length` and `get(i)`.
A view checks the element size and the segment bounds once, when it is made, and `get(i)` checks only the index and that the message keeps the same segment buffer.
`get` throws `BOUNDS` for any index other than the integers 0 to `length - 1`, and `SEGMENT` when the segment was replaced, detached or shrunk, including a resizable buffer shrunk past the segment.
A view returns the same values as the `listGet` getter of the same width.
A null pointer gives an empty view, a struct or capability pointer throws `KIND`, and segment data of a typed array type other than `Uint8Array` throws `SEGMENT`.
Times are median CPU time per element over 13 interleaved rounds on 1 pinned core, reading 1048576 elements.
On Node.js 24.24.0, `listViewU32(list).get(i)` takes 4.45 ns, against 15.6 ns for `listGetU32` in 0.2.7 and 11.1 ns now.
On Bun 1.4.5 it takes 1.10 ns, against 10.3 ns in 0.2.7 and 6.52 ns now.
Cap'n Proto C++ 1.4.0 takes 0.421 ns.
