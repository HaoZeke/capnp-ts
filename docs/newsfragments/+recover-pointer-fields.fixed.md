With `Message.onRecoverable` set, an Interface field that holds a pointer of another kind is now reported to the handler with the Cap'n Proto C++ 1.6.1 description and its `capnp/layout.c++` line, where `DynamicStructReader.get` threw before.
The field reads as a capability whose calls fail with `Calling capability extracted from a non-capability pointer.`, as C++ does with a `kj::ExceptionCallback` that records recoverable errors.
Without a handler the read still throws the same error.
