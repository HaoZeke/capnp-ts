`DynamicStructReader.get` of an Interface field now checks the pointer word without following it, as Cap'n Proto C++ 1.6.1 `readCapabilityPointer` does.
A capability behind a far or double-far pointer now throws the C++ schema mismatch error, where before it read as a capability.
When the message has a cap table, a capability index that the table does not hold, or an empty slot, now throws `Message contains invalid capability pointer.`, where before it read as a capability.
A far pointer or an out-of-bounds struct in an Interface field now throws the schema mismatch error and charges no words, as in C++.
A message with no cap table, such as one from `Message.fromFlat`, still reads a capability pointer as its index, where C++ throws, because `TextCodec` and other readers of such messages use it.
