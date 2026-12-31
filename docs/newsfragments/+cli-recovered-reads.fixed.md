`capnp-ts convert` writes what Cap'n Proto C++ 1.6.1 writes for a message with a pointer it cannot read.
Text and JSON output read the pointer as its default, binary, packed, flat and canonical output copy it as null, and the error block follows the message with status 1.
A root that is a list or another non-struct pointer is reported and converted as the empty struct, and a null root converts as the empty struct.
Canonical output fails as in C++ when a pointer written as null leaves the copy out of canonical form.
`canonicalize` reports a pointer it cannot copy through `Message.onRecoverable` when the message has a handler, and writes it as null.
With `Message.onRecoverable` set, `canonicalize` also fails as C++ does with `expected !allocated; FlatMessageBuilder's buffer was not large enough.` when `totalSize` stops on the traversal budget and the copy writes more words than it counted.
With `Message.onRecoverable` set and a fault recorded, or copy reads past the traversal budget, `canonicalize` now copies again as C++ does with the budget `totalSize` leaves, so it returns the C++ bytes, throws the C++ error and leaves the C++ budget instead of returning other bytes.
