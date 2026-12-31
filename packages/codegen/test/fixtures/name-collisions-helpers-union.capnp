@0x80007b3c1d2e4f7a;

# Top-level union structs and type parameters named after types a generated
# module declares for AnyPointer and brand parameters. The module the earlier
# capnpc-ts generated for it does not type-check.

struct CapnpAnyPointer { union { a @0 :Void; b @1 :UInt32; } }
struct CapnpText { union { a @0 :Void; b @1 :UInt32; } }
struct CapnpList { union { a @0 :Void; b @1 :UInt32; } }

struct Box(CapnpAnyPointer, CapnpBranded) {
  a @0 :CapnpAnyPointer;
  b @1 :CapnpBranded;
}

struct Holder {
  b @0 :Box(Text, Data);
  any @1 :AnyPointer;
}
