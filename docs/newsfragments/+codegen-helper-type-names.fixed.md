A schema may name a top-level enum, union struct or const, or a type parameter, `CapnpAnyPointer`, `CapnpAnyStruct`, `CapnpAnyList`, `CapnpCapability`, `CapnpBranded`, `CapnpText`, `CapnpData` or `CapnpList`.
Its generated module now type-checks, because the module declares its own type of that name as `__capnp_<name>`.
Modules of other schemas keep their exact output.
