`DynamicListBuilder.set`, `DynamicListBuilder.get` and the integer range checks of `DynamicStructBuilder.set` build their error messages only when the check fails.
The error codes and messages are the same as in 0.2.7.
Times are median CPU time per call over 13 interleaved rounds on 1 pinned core.
Setting 65536 elements of a `List(Int32)` is 2.40 times the speed of 0.2.7 on Node.js 24.24.0 (165 ns to 68.6 ns per call) and 4.88 times on Bun 1.4.5 (189 ns to 38.6 ns).
Setting a `UInt32` field is 1.56 times the speed on Node.js 24.24.0 (236 ns to 151 ns) and 2.24 times on Bun 1.4.5 (180 ns to 80.2 ns).
