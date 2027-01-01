With `Message.onRecoverable` set, a struct or list reader that a recovered read turned into its default now copies as an empty struct or an empty list.
This covers `DynamicStructBuilder.set` of a struct, list or AnyPointer field, `DynamicListBuilder.set` of a list element, and values read with `getAs`.
Cap'n Proto C++ 1.6.1 `setStruct` and `setList` copy the default reader the same way.
Before, the copy wrote a null pointer.
The list has the element size of its list type, so a struct list gets its tag word.
A reader read from such a default, such as a field of a root that could not be read, copies the same way.
A null struct or list field in the message still copies as null.
