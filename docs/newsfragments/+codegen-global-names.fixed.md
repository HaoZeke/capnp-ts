A schema may name a top-level enum or union struct `Array`, `BigInt`, `Error`, `Infinity`, `NaN`, `Object` or `Uint8Array`.
It may also have a const named `undefined` or a type parameter named `Uint8Array`.
Its generated module now type-checks and runs.
Generated code used those globals by name, so it read the schema's declaration in list setters, Data and Int64 getters and float defaults.
The module now refers to such a global as `__capnp_<name>`, and modules of other schemas keep their exact output.
