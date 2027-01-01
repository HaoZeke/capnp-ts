@0x80007b3c1d2e4f5b;

# Top-level unions named Ptr, StructBuilder, PtrKind and CapnpMessage, names
# generated modules also import from the runtime, and a type parameter named
# Ptr and StructBuilder. The module the earlier capnpc-ts generated for it
# does not type-check.

struct Ptr { union { a @0 :Int32; b @1 :Text; } }
struct StructBuilder { union { a @0 :Int32; b @1 :Text; } }
struct PtrKind { union { a @0 :Int32; b @1 :Text; } }
struct CapnpMessage { union { a @0 :Int32; b @1 :Text; } }

struct Inner { x @0 :UInt32; }
interface Svc { call @0 (n :UInt32) -> (m :UInt32); }

struct Holder {
  inner @0 :Inner = (x = 3);
  nums @1 :List(UInt32) = [1, 2];
  label @2 :Text = "dflt";
  any @3 :AnyPointer;
  svc @4 :Svc;
  which @5 :Ptr;
}

struct Box(Ptr, StructBuilder) {
  a @0 :Ptr;
  b @1 :StructBuilder;
  inner @2 :Inner;
}

const boxed :Inner = (x = 9);
