`Payload.getCap` and `Payload.getPipelinedCap` now refuse a far or double-far pointer whose target is a capability pointer.
They throw the C++ 1.6.1 schema mismatch error, as `readCapabilityPointer` does.
Before, such a pointer read as the capability.
The pipelined read refuses a far pointer in its final step before it follows it.
So a far pointer to a missing segment gives the same error.
The new `Ptr.isFarCapability` getter is true for a capability pointer read through a far pointer.
`RpcConnection.answerCapId` gives -1 for a far pointer to a capability in a Return.
`Payload.getPipelinedCap` reads a negative final field index as a null pointer.
