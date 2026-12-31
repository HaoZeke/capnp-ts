`SchemaLoader` now loads the built-in `capnp/stream.capnp:StreamResult` node when a loaded node depends on it, such as an interface with a streaming method, as Cap'n Proto C++ 1.6.1 does.
`allNodes` lists it, and its node is the one C++ compiles into `capnp::StreamResult`.
Before, the dependency stayed an unlisted placeholder.
