`capnp-ts eval` with `-p`, `-b` or `--flat` and also `-o` now writes the format the flags choose, as `capnp eval` does.
Before, `-o` won and `eval -p -obinary` wrote unpacked binary.
