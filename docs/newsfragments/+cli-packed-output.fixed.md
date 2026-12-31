`capnp-ts convert` to `packed` writes the same bytes as `capnp convert` for a message larger than the first segment of the copy.
It packed a one-segment copy, so a struct with a 16000-byte Data field packed to 28 bytes in 1 segment where `capnp` 1.6.1 writes 34 bytes in 2 segments.
It now packs the same copy that `binary` output writes.
The `compactFramed` option of `pack` still copies into one segment.
