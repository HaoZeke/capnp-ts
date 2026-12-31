`capnp-ts convert` writes what Cap'n Proto C++ 1.6.1 writes for a message with a pointer it cannot read.
Text and JSON output read the pointer as its default, binary, packed, flat and canonical output copy it as null, and the error block follows the message with status 1.
A root that is a list or another non-struct pointer is reported and converted as the empty struct, and a null root converts as the empty struct.
Canonical output fails as in C++ when a pointer written as null leaves the copy out of canonical form.
`canonicalize` with a `Message.onRecoverable` handler reports a pointer it cannot copy there and goes on, where it threw before.
It copies as Cap'n Proto C++ 1.6.1 does, with the traversal budget `totalSize` leaves, so it returns the C++ bytes and leaves the C++ budget.
A pointer that `totalSize` reads but the copy cannot, such as a `List(Void)` the budget left by `totalSize` does not cover, is reported with the C++ `copyPointer` text.
This holds when `totalSize` reports a fault on another pointer too, and a fault that both walks find is reported once.
When the copy is out of canonical form or needs more words than `totalSize` counted, it throws `CapnpError("CANONICAL")` with the C++ text, `expected builder.isCanonical()` or `expected !allocated; FlatMessageBuilder's buffer was not large enough.`, after the reports and returns no bytes.
