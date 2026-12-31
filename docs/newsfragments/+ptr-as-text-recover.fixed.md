`Ptr.asText` of a struct, a capability or a list of another element size now raises the schema mismatch of Cap'n Proto C++ 1.6.1 `getAs<Text>()`, with its text.
With `Message.onRecoverable` set the mismatch is reported there and the text reads as empty, as in C++, where it threw `KIND` before.
