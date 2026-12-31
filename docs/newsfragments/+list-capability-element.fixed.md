A `List(Interface)` element read through `DynamicListReader.get` now checks the pointer word without following it and checks the cap table, as an Interface field already did and as C++ 1.6.1 does.
A capability behind a far pointer is a schema mismatch, and when the message has a cap table, a capability index outside it throws `Message contains invalid capability pointer.`
With `Message.onRecoverable` set, both are reported there with the C++ 1.6.1 text and `capnp/layout.c++` line, and the element reads as a capability whose calls fail.
