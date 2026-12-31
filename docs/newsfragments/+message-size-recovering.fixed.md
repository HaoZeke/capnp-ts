With `onRecoverable` set, `totalSize` and `targetSize` record a malformed pointer, count nothing for it and go on, as Cap'n Proto C++ 1.6.1 does with a recording `kj::ExceptionCallback`.
The recorded errors carry the C++ text and location, a read over the traversal budget records the limit error before the bounds error, and the counts and the budget left match C++.
`targetSize(message)` throws `Root location out-of-bounds.` when the budget ends at the root pointer, as C++ does.
Without `onRecoverable` nothing changes.
