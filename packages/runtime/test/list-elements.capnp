@0x88ed73166f02a8b6;

struct Inner {
  a @0 :UInt64;
}

interface Iface {
  ping @0 () -> ();
}

struct CapHolder {
  i @0 :Iface;
}

struct Holder {
  li @0 :List(Iface);
  la @1 :AnyPointer;
  lc @2 :List(CapHolder);
  a @3 :AnyPointer;
}
