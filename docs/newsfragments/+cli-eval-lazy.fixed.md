`capnp-ts eval` evaluates a name in a schema file whose other declarations fail to compile, as Cap'n Proto C++ 1.6.1 `capnp eval` does.
The errors of declarations that the name does not use are not reported and the status is 0.
Errors that `capnp` reports for the whole file are still reported, and then the status is 1.
