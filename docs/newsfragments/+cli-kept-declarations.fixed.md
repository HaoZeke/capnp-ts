`capnp-ts encode`, `decode` and `convert` keep a declaration with an invalid ID, a name that breaks the naming rules or a name defined twice, as `capnp` 1.6.1 does.
A field of such a type now converts, and fields and enumerants keep their names in text and JSON.
An alias whose import fails is not defined, so a field of that alias reads as `Void`.
The errors are printed and the CLI exits with status 1.
