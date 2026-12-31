@0x80000f1130d1646e;

# A top-level node named ElemSize, a name generated modules also import from
# the runtime. The module the earlier capnpc-ts generated for it type-checks.

enum ElemSize { a @0; b @1; }
struct Holder { xs @0 :List(Int32); }
