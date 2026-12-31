`SchemaLoader.loadNode` and `loadCgr` now accept and reject the same nodes as Cap'n Proto C++ 1.6.1 `SchemaLoader::load`.
Every pointer in a node is checked with the message limits before the node is read, as the C++ copy does: an unknown pointer, an out-of-bounds pointer, a far pointer to an unknown segment, a node nested past the limit and a capability are rejected.
A node list read where a struct, list or brand is expected is checked with the C++ pointer kind errors, and a type tag or any-pointer kind that C++ does not know is rejected with `Supposedly-unreachable branch executed.` where C++ builds dependencies from it.
Parts that C++ does not read at load are decoded on first use: annotations, nested node names, parameter names, implicit parameters and the bytes of Text and Data default values.
A damaged one of these no longer stops the load; it throws when it is read.
