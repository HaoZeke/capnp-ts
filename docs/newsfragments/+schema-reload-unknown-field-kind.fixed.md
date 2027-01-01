`SchemaLoader` now accepts a reload of a struct where a field on either side has a `which` past group, as Cap'n Proto C++ 1.6.1 `CompatibilityChecker` skips such a field.
Before, the reload threw "a type was changed".
