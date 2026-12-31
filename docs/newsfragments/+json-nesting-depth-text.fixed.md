A JSON document nested past `maxNestingDepth` now throws `CapnpError` with code `DEPTH` and the Cap'n Proto C++ 1.6.1 text, for example `expected ++nestingDepth <= maxNestingDepth [65 <= 64]; JSON message nested too deeply.`
Before, the message was `JSON message nested too deeply`.
