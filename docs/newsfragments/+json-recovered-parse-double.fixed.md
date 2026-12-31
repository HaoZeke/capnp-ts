JSON decoding with an `onRecoverable` handler, as `capnp-ts convert` uses, now recovers from the malformed numbers that Cap'n Proto C++ 1.6.1 recovers from.
These are number tokens with no exponent digits, such as `1e` or `1E+`, and float fields given as strings such as `"abc"`, `""` or `"1,5"`.
Each records the C++ `kj/string.c++` error and decodes as 0.
Before, the decode threw.
Without a handler these inputs still throw.
