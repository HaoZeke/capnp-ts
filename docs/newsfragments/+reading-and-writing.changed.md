Reading a message is about four times as fast as in 0.2.4, and writing one four
to six times. The reader and the builder no longer allocate a `bigint` for every
pointer, a view for every number and a decoder for every text.
