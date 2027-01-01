A `capnp-ts` root type name may reach through an import, as `Imp.Foo`, `ImpFoo` with `using ImpFoo = import "b.capnp".Foo` and `import "b.capnp".Foo` do, and may start with `.` to name a file scope declaration.
The CLI compiles the name as the type of a field in a separate schema file, so `capnp` checks it: too many generic parameters and a generic argument that is not a pointer type are errors with the `capnp` 1.6.1 text and columns.
`eval`, `encode`, `decode` and `convert` compile copies of the files the name needs, so a file without an ID imported by a file with an ID, a file without an ID found through `-I`, and errors in declarations the name does not use give the `capnp` 1.6.1 output.
`eval` prints only the error of the declaration it evaluates, and a parse error in a struct body drops only that statement.
A struct named like a builtin type, such as `struct Text`, reads as that struct when it is the root type.
