A `capnp-ts` root type name may use an alias declared inside a generic struct, such as `Gen(Text).Self` where `Self` is `Gen(T)`.
The parameters of the struct are bound to the arguments of the name, or to `AnyPointer` when it gives none, as `capnp` 1.6.1 does.
Before, the CLI reported `'T' is not defined`.
