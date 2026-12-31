`JsonCodec`, `JsonCodec.setMaxNestingDepth` and `decodeJson` now refuse a `maxNestingDepth` that turned the cap off by mistake.
`Infinity` is no limit.
Any other value must be a whole number from 0 to `Number.MAX_SAFE_INTEGER`, and a value such as `NaN`, `-Infinity`, a negative number or a fraction throws `CapnpError` with code `ARG` before anything is decoded.
Before, `NaN` removed the cap.
