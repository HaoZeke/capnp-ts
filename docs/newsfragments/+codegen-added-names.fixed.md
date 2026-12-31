A schema that already uses the name of an added generated accessor, such as a field `xsBuilder` beside a list field `xs` or a nested enum named `Builder`, generates and type-checks again.
The older name stays, and the added accessor takes its name with `_` appended until it is free, such as `T_getXsBuilder_`.
A struct with a nested enum or union struct named `Ptr` now gets the pointer type `T_Ptr_`.
A schema with a top-level enum or union struct named `Orphan`, `ElemSize` or `ListBuilder` type-checks again: generated modules import those runtime types as `__capnp_Orphan`, `__capnp_ElemSize` and `__capnp_ListBuilder`.
