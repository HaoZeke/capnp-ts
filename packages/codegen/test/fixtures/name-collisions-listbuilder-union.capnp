@0x80003e1a62971481;

# A top-level node named ListBuilder, a name generated modules also import from
# the runtime. The module the earlier capnpc-ts generated for it type-checks.

struct ListBuilder { union { a @0 :Int32; b @1 :Int32; } }
struct Holder { xs @0 :List(Int32); }
