`Ptr.isNullP`, `Ptr.pointerTypeP`, `DynamicStructReader.has` and `DynamicValueReader.getPointerType` now charge the landing pad of a far pointer to the traversal budget at each call, as `followFars` does in Cap'n Proto C++ 1.6.1.
The pad is 1 word for a far pointer and 2 for a double-far pointer, and they read it for free before.
So a check of a far pointer field can now throw `TRAVERSAL` when the budget is spent, where it gave the result before.
With `Message.onRecoverable` set it reports the budget and the far pointer bounds error there and reads as null, as C++ does.
