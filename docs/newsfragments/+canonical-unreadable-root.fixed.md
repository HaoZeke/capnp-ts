With `Message.onRecoverable` set, `canonicalize` of a message without a root pointer, or with a traversal budget of 0, now reports the error and returns the empty struct, as Cap'n Proto C++ 1.6.1 does.
Before, it threw.
A budget of 1 still throws `Root location out-of-bounds.` after the limit report, as in C++.
