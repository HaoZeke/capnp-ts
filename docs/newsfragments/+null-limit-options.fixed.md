A `null` read limit option now means the default, as `undefined` does: `traversalWords`, `depthLimit`, `maxSegments`, `segmentLimit`, the `maxWords` of `unpack` and the `maxNestingDepth` of the JSON codec.
These threw `CapnpError("ARG")` before, while the `offset` of `readPackedFrame` already took `null` as 0.
`canonicalize(message, null)` reads with the message's own limits and budget, as with no `limits`, instead of a fresh budget.
`JsonCodec.setMaxNestingDepth(null)` still throws `ARG`.
