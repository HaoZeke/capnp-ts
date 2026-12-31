@0xd1f3c4a5b6e7f809;

struct Root {
  u8 @0 :UInt8;
  i16 @1 :Int16;
  u32 @2 :UInt32;
  i64 @3 :Int64;
  f32 @4 :Float32;
  f64 @5 :Float64;
  b @6 :Bool;
  text @7 :Text;
  data @8 :Data;
  ints @9 :List(Int32);
  bools @10 :List(Bool);
  texts @11 :List(Text);
  items @12 :List(Item);
  child @13 :Root;
  union {
    none @14 :Void;
    num @15 :UInt64;
    name @16 :Text;
  }
  color @17 :Color;
  voids @18 :List(Void);
  nested @19 :List(List(Int32));
}

struct Item {
  id @0 :UInt32;
  label @1 :Text;
}

enum Color {
  red @0;
  green @1;
  blue @2;
}
