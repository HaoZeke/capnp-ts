A received RPC exception whose `type` is outside `failed`, `overloaded`, `disconnected` and `unimplemented` is read as `failed`, as Cap'n Proto C++ 1.6.1 reads it.
The `RpcError` it becomes has `type` `failed` and no `wireType`, so an `Abort` echo or an exception passed on to another caller carries `failed`.
The vat used to keep the received number and send it on, as Cap'n Proto C++ 1.4.0 did.
An `RpcError` built with a `wireType` is still sent with that number.
