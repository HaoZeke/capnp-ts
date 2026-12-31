`canonicalize(message)` without a second argument now reads with the message's own nesting limit and traversal budget, as Cap'n Proto C++ 1.6.1 does through its `MessageReader`.
Before, it used the default limits of 64 levels and 8 Mi words.
The words it reads are charged to the message's budget, so a later read or a second `canonicalize` can exceed a small `traversalWords` limit.
Pass `canonicalize(message, {})` or explicit limits to keep the old behavior: a fresh budget, and the message's budget left alone.
`canonicalize` also gives back the root struct's words before it charges list copies, as C++ `totalSize` does, and charges the copy one read at a time, as C++ `copyPointer` does.
So 1 call charges the same word count as in C++, and a call that exceeds the budget keeps the charges of the reads before the one that fails.
