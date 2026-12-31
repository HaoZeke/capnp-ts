@0xd1f0e4a2b3c49a01;
# Fields of type json.capnp `Value`, read by json-value.test.ts and
# json-value-oracle.c++.

using Json = import "/capnp/compat/json.capnp";

struct Holder {
  value @0 :Json.Value;
  values @1 :List(Json.Value);
  nested @2 :List(List(Json.Value));
  choice :union {
    none @3 :Void;
    json @4 :Json.Value;
    text @5 :Text;
  }
  grp :group {
    inner @6 :Json.Value;
    n @7 :UInt32;
  }
  renamed @8 :Json.Value $Json.name("renamed-value");
  flat :union $Json.flatten() $Json.discriminator(name = "kind", valueName = "payload") {
    fa @9 :Json.Value;
    fb @10 :Int32;
  }
  wrapped @11 :Wrapper;
  after @12 :Text;
}

struct Wrapper {
  v @0 :Json.Value;
}

struct FlattenValue {
  f @0 :Json.Value $Json.flatten();
  t @1 :Text;
}

struct FlattenThenPlain {
  a @0 :Json.Value $Json.flatten();
  b @1 :Json.Value;
}

struct PlainThenFlatten {
  b @0 :Json.Value;
  a @1 :Json.Value $Json.flatten();
}

struct Base64Value {
  v @0 :Json.Value $Json.base64;
}

struct HexValue {
  v @0 :Json.Value $Json.hex;
}

struct DiscValue {
  u :union $Json.discriminator(name = "t") {
    a @0 :Json.Value;
    b @1 :Void;
  }
}
