`capnp-ts eval`, `encode`, `decode` and `convert` read a schema whose imports also lack a file ID, as Cap'n Proto C++ 1.6.1 does, also through import cycles.
An error in such an imported file is printed with its own path, line and column and the status is 1.
A schema tree that ships its own `capnp/c++.capnp` now also loads when a file in it has no ID or an unused declaration fails to compile.
Before, these commands stopped with the missing ID of the imported file or with the duplicate ID of the 2 copies of `c++.capnp`.
