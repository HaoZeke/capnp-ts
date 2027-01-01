`capnp-ts encode`, `decode` and `convert` read binary, packed, text and JSON input from stdin in pieces of 8 KiB.
Each message is written before the next one is read, as `capnp` 1.6.1 does.
Before, the CLI read all of stdin first and wrote nothing until the input ended.
An endless input used memory without bound.
The output is unchanged.
Flat, flat-packed and canonical input is still read whole, as `capnp` reads it.
