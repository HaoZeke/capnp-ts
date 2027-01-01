Without `Message.onRecoverable`, `DynamicStructBuilder.set` and `DynamicStruct.setRoot` now copy a far or double-far capability pointer at the nesting limit, as Cap'n Proto C++ 1.6.1 `copyPointer` does.
Before, the copy threw `DEPTH` with `Message is too deeply-nested or contains cycles.`
A capability missing from the cap table now fails with `Message contained invalid capability pointer.`, and a budget too small for the landing pad fails with the traversal limit, as in C++.
A `getP` of such a pointer now reads the capability, as it already did for a near capability pointer at the limit.
