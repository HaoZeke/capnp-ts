@0xc0ffee1234567892;

# A nested union struct named Ptr declares the type Outer_Ptr, which is also the
# name of the pointer type of Outer.
struct Outer {
  x @0 :UInt8;

  struct Ptr {
    union {
      a @0 :Void;
      b @1 :UInt8;
    }
  }
}

struct User {
  outer @0 :Outer;
  outers @1 :List(Outer);
}
