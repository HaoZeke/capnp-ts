Generated list field getters pass the element size of the schema type to `readListPointer`, so an empty list of an incompatible encoding throws `SCHEMA` as the Cap'n Proto C++ 1.6.1 getter does, where it read as an empty list before.
With `Message.onRecoverable` set, such a list is reported there and the getter returns the field default.
Regenerate bindings to pick this up.
