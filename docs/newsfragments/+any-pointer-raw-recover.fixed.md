With `Message.onRecoverable` set, `Ptr.getAnyPointer` now reports a target past the nesting limit, out of bounds, behind a broken far pointer or of an unknown pointer type and returns a null pointer, as the Cap'n Proto C++ 1.6.1 `getAs` that reads the target does.
Before, it threw in both modes.
Struct getters on a list or capability handle now report the C++ struct mismatch once per handle and read as an empty struct when `onRecoverable` is set, and `getP` on such a handle throws `KIND` with the C++ text when it is not.
