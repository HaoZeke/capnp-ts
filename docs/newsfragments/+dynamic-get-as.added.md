`DynamicValueReader.getAs(target)` reads the target of an AnyPointer value as a struct, list, Text, Data or Interface type, like `AnyPointer::Reader::getAs<T>()` of Cap'n Proto C++ 1.6.1.
It runs the checks of that read: a pointer of another kind or a list of another element size throws the C++ error.
With `Message.onRecoverable` set, the error is reported there and the read gives the empty value, as in C++.
A far or double-far pointer to a capability is refused when read as an Interface type, as `readCapabilityPointer` does.
