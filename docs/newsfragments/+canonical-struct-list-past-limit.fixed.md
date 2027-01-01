With `Message.onRecoverable` set, `canonicalize` of a non-empty struct list past the nesting limit now returns the Cap'n Proto C++ 1.6.1 bytes.
Each element is reported with the C++ `getStructElement` text and copied as an empty struct, and each non-null element pointer is reported once with the `totalSize` text.
Before, it threw the nesting error, and a second call could leave another traversal budget than C++.
