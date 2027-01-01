`capnp-ts encode`, `decode` and `convert` report the errors of a struct only when `capnp` 1.6.1 loads that struct.
A root type that only names a struct with errors now converts with status 0 for binary output, as in `capnp`.
Text output reports the errors of the types of the root fields, and JSON those of every type the root reaches.
An error in an imported file no longer stops the conversion.
