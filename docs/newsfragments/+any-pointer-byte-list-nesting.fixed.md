A byte list read through an AnyPointer field at the nesting limit now throws the C++ 1.6.1 nesting error when it is opened as a `DynamicListReader` or copied with `DynamicStructBuilder.set`, where before it read as a list and was copied.
It still reads as text or data, which spend no nesting level, as in C++.
With `Message.onRecoverable` set, the error is reported with `capnp/layout.c++` line 2277 for the list or line 1979 or 2000 for the copy, and the list reads as empty or the copy writes null.
A recovering copy of an AnyPointer field now also reports a far pointer to an unknown segment and writes null, where before it threw.
