`capnp-ts convert` and `decode --flat` read flat input of 1 to 7 bytes as Cap'n Proto C++ 1.6.1 does.
The empty struct is written, the missing root pointer error follows it and the status is 1.
Before, the CLI wrote nothing and stopped with `flat input shorter than one word`.
