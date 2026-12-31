A `capnp-ts` root type name may use an alias declared inside a generic struct that names a nested type, such as `Box(Text).IntNested` where `IntNested` is `Nested(Text)`.
The type keeps the arguments of every enclosing generic scope, at any depth and through aliases of aliases, as Cap'n Proto C++ 1.6.1 does.
Before, the arguments of the enclosing scopes were dropped and their parameters read as `AnyPointer`.
