`canonicalize` reads the root as Cap'n Proto C++ 1.6.1 `getRoot<AnyStruct>()` does.
A message without a root pointer now fails with `Message did not contain a root pointer.` instead of the bare `FRAMING` code.
A list root is rejected as a schema mismatch before its body is charged to the traversal budget, and a capability root past the nesting limit fails with the nesting error.
