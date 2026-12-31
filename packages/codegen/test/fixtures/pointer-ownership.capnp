@0xa0cab3fa5e23e071;

struct Inner {
  n @0 :Int32;
  t @1 :Text;
}

interface Iface {}

struct Holder {
  t @0 :Text;
  d @1 :Data;
  s @2 :Inner;
  a @3 :AnyPointer;
  c @4 :Iface;
  child @5 :Holder;
  sd @6 :Inner = (n = 4, t = "dflt");
  choice :union {
    none @7 :Void;
    text @8 :Text;
    blob @9 :Data;
  }
  cap2 @10 :Iface;
}
