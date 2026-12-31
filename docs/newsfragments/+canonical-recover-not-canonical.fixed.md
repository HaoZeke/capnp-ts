`canonicalize` with `Message.onRecoverable` set throws `CapnpError("CANONICAL")` with the Cap'n Proto C++ 1.6.1 text `expected builder.isCanonical()` when a pointer it could not copy leaves the result out of canonical form.
C++ 1.6.1 records the errors and then fails that check; capnp-ts returned the bytes.
Where the result is still canonical, the bytes are returned as before.
