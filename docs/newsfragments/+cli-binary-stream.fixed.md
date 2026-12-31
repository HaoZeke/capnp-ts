`capnp-ts convert` and `decode` read binary input as the C++ 1.6.1 `InputStreamMessageReader` reads it.
A frame cut short by the end of the input is read with zeros in place of the missing bytes, a segment table of 512 or more segments gives 1 empty segment, and a frame with an empty first segment has no root.
Each case writes the empty or partial message, reports the C++ error after it and goes on with the rest of the input, with status 1.
Each message consumes at least 1 byte, so a stream of bad frames ends.
A frame may add at most 128 MiB of zeros past the end of the input, where capnp allocates any size its table declares.
