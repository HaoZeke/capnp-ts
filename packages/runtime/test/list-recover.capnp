@0xd2b1c8e4f6a39071;

struct Elem {
  a @0 :UInt32;
  t @1 :Text;
}

struct Holder {
  u32 @0 :List(UInt32);
  u32d @1 :List(UInt32) = [7, 8];
  texts @2 :List(Text);
  name @3 :Text = "dflt";
  inner @4 :List(List(UInt8));
  elems @5 :List(Elem);
}
