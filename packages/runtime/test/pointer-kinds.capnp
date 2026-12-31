@0xb7e4c1a2d3f50617;

struct Inner {
  a @0 :UInt64;
  t @1 :Text;
}

interface Iface {
  ping @0 () -> ();
}

struct Holder {
  s @0 :Inner;
  l @1 :List(UInt8);
  ls @2 :List(Inner);
  t @3 :Text;
  d @4 :Data;
  i @5 :Iface;
  a @6 :AnyPointer;
  sd @7 :Inner = (a = 5, t = "dv");
  td @8 :Text = "dflt";
  dd @9 :Data = 0x"0102";
  ll @10 :List(List(UInt8));
  lt @11 :List(Text);
  ldd @12 :List(Data);
  li @13 :List(Iface);
}

struct Root {
  h @0 :Holder;
  donor @1 :Holder;
}
