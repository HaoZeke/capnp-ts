`capnp-ts` writes its output to stdout and stderr before it goes on, as `capnp` 1.6.1 does.
Before, Node and Bun kept output that a slow reader had not taken in memory.
The CLI went on reading input meanwhile.
A reader that closes stdout early now gives `capnp-ts: EPIPE: broken pipe, write` and status 1.
Node printed an unhandled error with its stack there before.
