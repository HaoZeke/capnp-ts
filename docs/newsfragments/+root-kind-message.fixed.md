A message root that is not a struct pointer now gives the error message of Cap'n Proto C++ 1.6.1 `getRoot`, for example `expected ref->kind() == WirePointer::STRUCT [3 == 0]; Schema mismatch: Message contains non-struct pointer where struct pointerwas expected.`
`Message.root()` gives it for an OTHER pointer that is not a capability, where it gave `Unknown pointer type.`, and still returns a list or capability root.
`readDynamicRoot` and `SchemaLoader.loadCgr` give it for a list or capability root too, where they gave `expected struct or null pointer for ...` and `CodeGeneratorRequest root is not a struct`.
The error code stays `KIND`, and the same messages are rejected.
