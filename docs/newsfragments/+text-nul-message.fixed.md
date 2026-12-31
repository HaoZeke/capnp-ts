Text that does not end in a NUL now gives the error message of Cap'n Proto C++ 1.6.1 from `listGetText` and from Text values of the dynamic API, as `getText` already did.
The message names the last byte, or the size check for Text of 0 bytes.
The error code stays `TEXT`.
