With `Message.onRecoverable` set, `DynamicStructBuilder.set` and `DynamicStruct.setRoot` now charge the landing pad of a far or double-far pointer once when they copy it.
Cap'n Proto C++ 1.6.1 `copyPointer` does the same.
Before, the copy charged the pad twice, so it could report the traversal limit or throw `TRAVERSAL` where C++ copies the pointer.
A struct or list past the nesting limit inside a copied struct or list is now reported after the far hop.
The report has the `copyPointer` text at `capnp/layout.c++` line 1979 or 2000, where it had the `totalSize` text at line 786.
