@0xc5f1d2a3b4e60718;

struct NameId {
  name @0 :Text;
  id @1 :UInt64;
}

struct Old {
  names @0 :List(Text);
}

struct New {
  items @0 :List(NameId);
}
