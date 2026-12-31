`readPackedFrame` and `readPackedMessage` read one packed message the way Cap'n Proto C++ `PackedMessageReader` does.
They accept and reject the same inputs as C++ 1.6.1.
Empty or cut input throws `Premature EOF`.
A zero or verbatim run that crosses the end of the first word, the segment table or the last segment throws `Packed input did not end cleanly on a segment boundary.`
A frame of 512 or more segments throws `Message has too many segments.`
Segments past the traversal limit throw `Message is too large.` before anything is allocated.
A `traversalWords` option that is not a whole number of 0 or more, or a `depthLimit` that is not a whole number, throws `CapnpError` with code `ARG` before anything is read.
`readPackedFrame` returns the stream frame and the offset after the packed message, so a stream of packed messages can be read one at a time.
`unpack` is unchanged and still decodes every tag in the buffer, so `Message.fromFlat(unpack(bytes))` keeps accepting some inputs that C++ rejects, such as empty input and `00 10`.
The errors that `unpack` throws for a cut packed frame now read `Premature EOF`, as in C++.
