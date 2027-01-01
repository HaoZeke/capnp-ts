`SchemaLoader.loadNode` of an element of a node list encoded as a list of 8, 16 or 32 bit values now reads a node whose id is the element value, as Cap'n Proto C++ 1.6.1 widens such a struct to 1 data word when it copies it.
Before, it read id 0.
