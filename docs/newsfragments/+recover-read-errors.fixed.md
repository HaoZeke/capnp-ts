With `Message.onRecoverable` set, a struct field read now reports and recovers from the errors Cap'n Proto C++ 1.6.1 recovers from, as list, Text and Data reads already did.
These are a far pointer to an unknown segment or past the segment end, a double-far pad that names an unknown segment or is not far, a struct past the segment end, the traversal limit and the nesting limit.
Each is reported with the C++ description and its `capnp/layout.c++` line, and the field reads as C++ reads it.
The traversal limit gives 2 reports, the second at the bounds check, as in C++.
A struct field with a default at the nesting limit is reported twice and reads as an empty struct, as in C++.
With the handler, `DynamicStructReader.get` reads an Interface field from its pointer word without following it, as C++ does, and a capability index that the cap table does not hold is reported and reads as a capability whose calls fail with `Calling invalid capability pointer.`
Without a handler these reads throw the same errors as before.
`capnp-ts decode` and `capnp-ts convert` now print a message with an out-of-bounds struct field as `capnp` does.
