@0xd1e2f3a4b5c6d701;

# Every scalar type, with and without a default, plus a union and a group, so
# the compiler packs fields into holes of each width.

enum Color { red @0; green @1; blue @2; }

struct Scalars {
  v @0 :Void;
  b @1 :Bool;
  i8 @2 :Int8;
  i16 @3 :Int16;
  i32 @4 :Int32;
  i64 @5 :Int64;
  u8 @6 :UInt8;
  u16 @7 :UInt16;
  u32 @8 :UInt32;
  u64 @9 :UInt64;
  f32 @10 :Float32;
  f64 @11 :Float64;
  e @12 :Color;
  bd @13 :Bool = true;
  i8d @14 :Int8 = -7;
  i16d @15 :Int16 = -300;
  i32d @16 :Int32 = -70000;
  i64d @17 :Int64 = -9007199254740993;
  u8d @18 :UInt8 = 200;
  u16d @19 :UInt16 = 60000;
  u32d @20 :UInt32 = 4000000000;
  u64d @21 :UInt64 = 18446744073709551615;
  f32d @22 :Float32 = 1.5;
  f64d @23 :Float64 = -0.25;
  ed @24 :Color = blue;
  b2 @25 :Bool;
  u :union {
    ua @26 :UInt16;
    ub @27 :Float64 = 2.5;
  }
  g :group {
    gx @28 :Int8;
    gy @29 :UInt32 = 5;
  }
}
