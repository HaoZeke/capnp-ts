@0xd1c2b3a495867788;

interface Iface {
  ping @0 () -> ();
}

struct S {
  cp @0 :Capability;
  i @1 :Iface;
  lcp @2 :List(Capability);
}
