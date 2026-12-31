The read limit options now refuse values that turned a limit off by mistake.
This covers `traversalWords`, `depthLimit`, `maxSegments` and `segmentLimit` of `Message.fromFlat`, `Message.viewFlat`, `Message.fromSegments`, `messageFromRawSegment` and `canonicalize`, and the `maxWords` of `unpack`.
`Infinity` still means no limit.
A word or segment count must otherwise be a whole number from 0 to `Number.MAX_SAFE_INTEGER`.
`depthLimit` is a C++ `int`, so it must otherwise be a whole number from -2147483648 to 2147483647.
Any other value, such as `NaN`, `-Infinity`, a negative count or a fraction, throws `CapnpError` with code `ARG` before anything is read.
Before, `NaN` turned the traversal, nesting and `unpack` limits off.
A `depthLimit` of 0 or less now fails the first read with the limit as given, as in Cap'n Proto C++ 1.6.1, for example `[-1 > 0]` where it printed `[0 > 0]`.
