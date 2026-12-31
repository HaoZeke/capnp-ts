With `onRecoverable` set, `Message.root` records a missing root pointer and reads the root as null, as Cap'n Proto C++ 1.6.1 does with a recording `kj::ExceptionCallback`.
A traversal budget of 0 records the limit error and the missing root, and a budget of 1 records the limit error and throws `Root location out-of-bounds.`, as C++ does.
`totalSize` and `targetSize` of such a root count nothing, and `canonicalize` still throws on a root it cannot read.
Without `onRecoverable` nothing changes.
