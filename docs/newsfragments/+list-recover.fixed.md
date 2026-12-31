With `Message.onRecoverable` set, list and blob schema errors are reported there and the read continues with the Cap'n Proto C++ 1.6.1 result, where they threw before.
This covers a list of an incompatible element size, a pointer of another kind where a list, struct, text or data is expected, a text without its NUL and a `List(Bool)` read as structs.
The read gives an empty list, the default value or default elements, through the list getters, the list views, the list copies and the dynamic API.
`capnp-ts decode` uses this mode and now prints such messages as `capnp decode` does.
Without `onRecoverable` these reads throw as before, and bounds, nesting and traversal limit errors throw in both modes.
