`Ptr.listGetStruct` and the struct elements of `Ptr.listGetP` past the nesting limit are now a recoverable error, as in Cap'n Proto C++ 1.6.1 `ListReader::getStructElement`.
With `Message.onRecoverable` set the limit is reported there with `capnp/layout.c++` line 3165 and the element reads as an empty struct, where the read threw `DEPTH` before.
Without a handler the read still throws `DEPTH` with the C++ text.
