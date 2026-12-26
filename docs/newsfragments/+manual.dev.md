The manual tells you how to install 0.2.5 from a GitHub checkout: `bun install`, `bun run build`, `bun pm pack`, then `npm install` of `haozeke-capnp-0.2.5.tgz`, with that tarball in `overrides`.
`npm install @haozeke/capnp` is available from 0.2.6.
From 0.2.6 the text lexer stops at 64 nested lists.
64 empty () decode.
A value inside 64 parentheses is a parse error, `64-64: Parse error.`
64 [] into AddressBook fail with `expected expression.isTuple(); Input does not contain a struct.`
