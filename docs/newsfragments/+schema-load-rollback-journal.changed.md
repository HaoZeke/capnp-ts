`SchemaLoader` now saves only the records a load changes, so that a rejected load can be rolled back.
It copied every record it held before each node, so loading a request of n nodes took time in n squared.
