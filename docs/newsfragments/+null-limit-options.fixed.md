A `null` read limit option now means the default, as `undefined` does: `traversalWords`, `depthLimit`, `maxSegments`, `segmentLimit`, the `maxWords` of `unpack` and the `maxNestingDepth` of the JSON codec.
These threw `CapnpError("ARG")` before, while the `offset` of `readPackedFrame` already took `null` as 0.
`JsonCodec.setMaxNestingDepth(null)` still throws `ARG`.
