The manual tells you how to install 0.2.6 from a GitHub checkout: `bun install`, `bun run build`, `bun pm pack`, then `npm install` of `haozeke-capnp-0.2.6.tgz` in another directory, with that tarball in `overrides`.
The 3 packages are not on the npm registry.
The first npm publish is 0.2.6.
From 0.2.6 the text lexer rejects depth past 64.
Parentheses and brackets share 1 counter and stop at 64, as in Cap'n Proto 1.6.1.
64 empty () decode.
A value inside 64 parentheses is a parse error, `64-64: Parse error.`
64 [] into AddressBook fail with `expected expression.isTuple(); Input does not contain a struct.`
1 more parenthesis or bracket is `64-64: Parse error.`
