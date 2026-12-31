`capnp-ts convert` and `decode` read packed input one message at a time with `readPackedFrame`, as `capnp` does with `PackedMessageReader`.
Input that `capnp` 1.6.1 cannot read, such as `00 10` or a run that crosses a segment boundary, now fails instead of being unpacked as raw words, and the messages before a bad one are still written.
For some of these inputs `capnp` recovers without consuming input and never exits, while `capnp-ts` exits with status 1.
`flat-packed` input is decoded as one run of words with no segment table, as `capnp convert` reads it, so a zero or verbatim run may cross any word, and a cut-off tag fails with the `capnp` error text.
