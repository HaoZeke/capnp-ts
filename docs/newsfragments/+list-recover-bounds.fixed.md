With `Message.onRecoverable` set, a list, text or data read now also reports a malformed pointer there and reads the default, as Cap'n Proto C++ 1.6.1 does, where it threw `BOUNDS`, `SEGMENT` or `KIND`.
This covers a list, text or data pointer past the end of its segment, a far pointer to a missing segment or past its end, a double-far pointer with a bad landing pad, and an inline composite list whose tag is not a struct or whose elements overrun its word count.
It holds for the typed and untyped opens, the per-element getters, the list views, the list copies and the dynamic API, and nothing past the segment is read.
Without `onRecoverable` these reads throw as before, and a struct pointer out of bounds and the nesting and traversal limits throw in both modes.
