The root type of `capnp-ts encode`, `decode` and `convert` may name a `using` alias of a `.capnp` schema, as with Cap'n Proto C++ 1.6.1.
An alias in the file scope or in a struct or interface scope is expanded, also inside brand arguments and before a nested name, for example `BrandedAlias.Inner`.
