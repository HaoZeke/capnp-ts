@0x80007b3c1d2e4f6a;

# Top-level enums named after each type a generated module declares for
# AnyPointer and brand parameters. The module the earlier capnpc-ts generated
# for it does not type-check.

enum CapnpAnyPointer { a @0; }
enum CapnpAnyStruct { a @0; }
enum CapnpAnyList { a @0; }
enum CapnpCapability { a @0; }
enum CapnpBranded { a @0; }
enum CapnpText { a @0; }
enum CapnpData { a @0; }
enum CapnpList { a @0; }

struct Inner { x @0 :UInt32; }

struct Box(T) {
  a @0 :T;
  t @1 :Text;
  any @2 :AnyPointer;
  which @3 :CapnpText;
}

struct Holder {
  b @0 :Box(Text);
  c @1 :Box(Data);
  d @2 :Box(List(Inner));
}
