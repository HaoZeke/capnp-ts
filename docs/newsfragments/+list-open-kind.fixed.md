`DynamicStruct.Builder.get` and `DynamicList.Builder.get` now refuse a struct or capability pointer that they would open as a list for writing.
They throw `KIND` with the Cap'n Proto C++ 1.6.1 message and leave the pointer unchanged, also when it sits behind a far pointer.
Before, such an element of `List(List(Void))` opened as an empty list.
Such an element of `List(List(Struct))` was overwritten with an empty struct list.
A struct field of list type threw `KIND` with the message `slot is not a list`.
