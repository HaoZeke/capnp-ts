A capability pointer read as a struct or a list at the nesting limit now fails with `Message is too deeply-nested or contains cycles.`, as Cap'n Proto C++ 1.6.1 `readStructPointer` and `readListPointer` do, instead of the schema mismatch error.
Below the limit the schema mismatch error is unchanged.
