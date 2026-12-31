A schema may name a top-level enum or union struct `Ptr`, `StructBuilder`, `PtrKind` or `CapnpMessage`, or a type parameter `Ptr` or `StructBuilder`.
Its generated module now type-checks and runs, because the module imports that runtime export as `__capnp_<name>`.
A const named with a JavaScript reserved word, such as `class`, `new`, `default`, `await` or `eval`, is now exported with `_` appended.
Its module did not parse before.
Modules of other schemas keep their exact output.
