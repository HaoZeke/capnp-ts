`canonicalize` charges a struct list to the traversal budget before it checks the list's tag word, as Cap'n Proto C++ 1.6.1 `totalSize` does.
A struct list with a tag that is not a struct pointer, or with elements that overrun the list, now leaves the same budget as C++ after the error, and a budget too small for the list now gives the traversal error first.
