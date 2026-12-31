3 error messages now use the Cap'n Proto C++ 1.6.1 wording.
`canonicalize` of a message with a capability pointer says `Cannot create a canonical message with a capability`.
A struct list whose tag word is not a struct pointer now carries the C++ precondition prefix, for example `expected tag->kind() == WirePointer::STRUCT [1 == 0];`.
`isCanonical` past the nesting limit now gives the full C++ message instead of the bare `DEPTH` code; the error code is still `DEPTH`.
