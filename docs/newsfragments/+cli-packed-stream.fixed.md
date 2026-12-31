`capnp-ts convert` and `decode` go on after a packed read error as Cap'n Proto C++ 1.6.1 `PackedInputStream` and the `capnp convert` loop do.
The message is written with the bytes read so far, the C++ error follows it, and the next message starts where the packed reader stopped.
A packed frame may add at most 128 MiB of zeros past the end of the input.
Where capnp reads the same packed bytes again without end, `capnp-ts` writes the same first message and error, then exits with status 1.
