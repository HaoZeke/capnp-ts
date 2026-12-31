With `Message.onRecoverable` set, a list, text or data read past the nesting limit or the traversal limit now reports the error there and reads the default or an empty list, as Cap'n Proto C++ 1.6.1 does, where it threw `DEPTH` or `TRAVERSAL`.
A read past the traversal limit reports `Exceeded message traversal limit` and then the check that charged it, including the amplified list check of a `List(Void)` or a list of zero-size structs, and charges nothing, as C++ does.
A list default read at the nesting limit is reported and reads as an empty list.
Without `onRecoverable` these reads throw as before, and struct reads are unchanged.
