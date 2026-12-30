The primitive list getters `listGetU8`, `listGetU16`, `listGetU32`, `listGetU64`, `listGetF64` and `listGetBool` (standalone exports and `Ptr` methods) compute the element offset directly for a list of their exact element size and an index that is an integer number below the length.
Every other call runs the same checks as 0.2.7, in the same order, with the same error codes and messages.
`listGetU64` and `listGetF64` read through a `DataView` that the message keeps for each segment while the segment's data stays the same `Uint8Array`.
Times are median CPU time per element over 13 interleaved rounds on 1 pinned core, reading 1048576 elements, or 262144 for `listGetU64`.
On Node.js 24.24.0, `listGetU8` is 1.52 times the speed of 0.2.7 (10.4 ns to 6.89 ns), and `listGetF64` is 1.95 times (21.7 ns to 11.2 ns).
On Bun 1.4.5, `listGetU32` is 1.59 times the speed of 0.2.7 (10.3 ns to 6.52 ns), `listGetU64` is 1.81 times (34.6 ns to 19.1 ns), and `listGetU8` is 2.43 times (3.81 ns to 1.57 ns).
A call that takes the general path, such as `listGetU32` on a struct list, takes 0.6 ns more on Node.js (14.7 ns to 15.2 ns).
Cap'n Proto C++ 1.4.0 reads one `List(UInt32)` element in 0.421 ns on the same core.
