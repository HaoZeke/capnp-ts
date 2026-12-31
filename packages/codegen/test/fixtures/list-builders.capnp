@0xc7a1e2b3d4f50617;

struct Inner {
  a @0 :UInt32;
  b @1 :Text;
}

enum Color {
  red @0;
  green @1;
  blue @2;
}

struct Root {
  voids @0 :List(Void);
  bools @1 :List(Bool);
  i8s @2 :List(Int8);
  u16s @3 :List(UInt16);
  i32s @4 :List(Int32);
  u64s @5 :List(UInt64);
  f32s @6 :List(Float32);
  f64s @7 :List(Float64);
  colors @8 :List(Color);
  texts @9 :List(Text);
  blobs @10 :List(Data);
  nested @11 :List(List(Int16));
  inners @12 :List(Inner);
  ints @13 :List(Int32) = [5, 6];
  choice :union {
    none @14 :Void;
    picked @15 :List(UInt8);
  }
}
