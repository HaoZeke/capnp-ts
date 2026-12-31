`canonicalize` and `deepCopyPtr` now read the pointers of struct list elements with the list's own nesting limit, as Cap'n Proto C++ 1.6.1 `copyPointer` and `totalSize` do.
A message whose deepest object sits under a struct list element was rejected at a nesting limit 1 lower than the one C++ needs; it is now accepted at the same limit.
`isCanonical` still spends 1 level for each element, as C++ `ListReader::isCanonical` does.
When the limit runs out at a struct list element, `canonicalize` reports the C++ text: `Message is too deeply-nested.` when an element holds a pointer, and the copy text when every element pointer is null.
