A read of the same or another message inside an `onRecoverable` callback now reads as it does outside the callback.
Before, a callback called during `totalSize` or `canonicalize` saw the state of that walk.
A copy read of another message with a handler then reported a malformed pointer and read it as null instead of throwing.
This also holds for a callback called during a recovering copy with `DynamicStructBuilder.set` or `DynamicStruct.setRoot`.
