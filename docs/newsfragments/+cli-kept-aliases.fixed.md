`capnp-ts encode`, `decode` and `convert` keep an alias of a type whose name breaks the naming rules, such as `using Dep = dep`, as `capnp` 1.6.1 does.
A field of the alias now converts, and the CLI prints the 2 naming errors and exits with status 1.
