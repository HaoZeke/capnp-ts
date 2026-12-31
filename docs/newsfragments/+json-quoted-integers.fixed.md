`JsonCodec` reads an integer written as a JSON string the way Cap'n Proto 1.6.1 does.
Leading whitespace, a `+` sign, a `0x` prefix after an optional `-`, and leading zeros read as decimal are now accepted.
An unsigned field takes ` -1` as 18446744073709551615 and refuses a string that starts with `-`.
Errors carry the C++ descriptions, and the 1.6.1 decoder agrees on 17344 of 17344 probed strings across the 8 integer widths.
`capnp-ts convert json:binary` now recovers like `capnp`: a string that is not a number gives 0, a value too wide for its field is cut to the field width, and the message is written before the error report.
