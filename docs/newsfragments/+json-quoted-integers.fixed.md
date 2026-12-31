`JsonCodec` reads an integer written as a JSON string the way Cap'n Proto 1.6.1 does.
Leading whitespace, a `+` sign, a `0x` prefix after an optional `-`, and leading zeros read as decimal are now accepted.
A `UInt64` field takes ` -1` as 18446744073709551615, a narrower unsigned field refuses it as out of range, and an unsigned field refuses a string that starts with `-`.
Errors carry the C++ descriptions.
`capnp-ts convert json:binary` now recovers like `capnp`: a string that is not a number gives 0, a value too wide for its field is cut to the field width, and the message is written before the error report.
