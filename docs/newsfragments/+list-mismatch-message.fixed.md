A list read with an element type that its wire size cannot hold now gives the error message of Cap'n Proto C++ 1.6.1.
The message names the failed check and the compared sizes, for example `expected expectedDataBitsPerElement <= dataSize [32 <= 16]; Schema mismatch: Message contained list with incompatible element type.`
A bit list read as another type and a struct list read as `List(Bool)` drop the extra `Schema mismatch: ` prefix, as in C++.
The error code stays `SCHEMA`, and the list getters, list views and dynamic list readers give the same message.
