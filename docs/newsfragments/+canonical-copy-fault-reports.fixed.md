With `Message.onRecoverable` set, `canonicalize` now reports the faults that only the Cap'n Proto C++ 1.6.1 copy meets with the C++ text and line.
A capability is reported by the copy and not by the size walk, followed by `Message contained invalid capability pointer.` when the message has no cap table entry for it.
A pointer of the reserved kind or a capability at the nesting limit is no longer reported as too deeply nested by the copy, and the reserved kind gives the `copyPointer` text.
The amplified list checks of the copy keep their lines 2033 and 2062.
