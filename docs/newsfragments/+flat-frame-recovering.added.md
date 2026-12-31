`fromFlat` and `viewFlat` take `onRecoverable` in their options and set it on the message before the frame is read.
A segment count that overflows, a frame that ends inside its segment table and a first segment that ends early are then reported there with the Cap'n Proto C++ 1.6.1 text and `capnp/serialize.c++` line, and the message has no segments, as `FlatArrayMessageReader` does with a recording `kj::ExceptionCallback`.
A later segment that ends early is reported the same way and the message keeps its first segment.
Without the option these frames throw as before.
