The manual tells you how to install 0.2.5 from a GitHub checkout: `bun install`, `bun run build`, `bun pm pack`, then `npm install` of `haozeke-capnp-0.2.5.tgz` in another directory, with that tarball in `overrides`.
The 3 packages are not on the npm registry.
The first npm publish is 0.2.6.
0.2.6 rejects depth past 64.
From 0.2.6 the text lexer stops at 64 nested lists.
64 empty () decode.
A value inside 64 parentheses is a parse error, `64-64: Parse error.`
64 [] into AddressBook fail with `expected expression.isTuple(); Input does not contain a struct.`
