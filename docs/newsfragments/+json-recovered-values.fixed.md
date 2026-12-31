JSON decoding with an `onRecoverable` handler, as `capnp-ts convert` uses, recovers from the values Cap'n Proto C++ 1.6.1 recovers from.
A number outside the range of an integer field is stored as the nearest bound, and a fraction is dropped, each with the C++ `Value out-of-range for requested type.` error.
A value that is not an array for a list stores an empty list, a value that is not a string for an enum stores enumerant 0, and a value that is not an object for a struct leaves it unset.
`capnp-ts convert` writes the message, reports the first error after it and reads the next message of the stream.
