When a `capnp-ts` root type reaches both a shipped and the installed copy of a standard file, such as `capnp/schema.capnp`, the CLI prints the duplicate ID errors, converts the input and exits with status 1, as `capnp` 1.6.1 does.
Text and binary formats count the types the root reaches; JSON also counts annotations, and the annotations of the second copy do not apply.
A root that reaches 1 copy converts with status 0, and the warning `capnp` prints for 1 file at 2 paths is printed only when the root reaches both paths.
