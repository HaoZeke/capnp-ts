@0xd5b1f3a2c4e60718;

# Schema of the CLI cases in scripts/diff-fuzz/run.mjs.

enum Kind {
  zero @0;
  one @1;
  two @2;
  three @3;
}

struct Root {
  voidField @0 :Void;
  boolField @1 :Bool;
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
  text @12 :Text;
  data @13 :Data;
  kind @14 :Kind;
  child @15 :Root;
  voids @16 :List(Void);
  bools @17 :List(Bool);
  i8s @18 :List(Int8);
  i16s @19 :List(Int16);
  i32s @20 :List(Int32);
  i64s @21 :List(Int64);
  u8s @22 :List(UInt8);
  u16s @23 :List(UInt16);
  u32s @24 :List(UInt32);
  u64s @25 :List(UInt64);
  f32s @26 :List(Float32);
  f64s @27 :List(Float64);
  texts @28 :List(Text);
  blobs @29 :List(Data);
  kinds @30 :List(Kind);
  children @31 :List(Root);
  nested @32 :List(List(Int32));
  choice :union {
    none @33 :Void;
    num @34 :Int32;
    name @35 :Text;
    item @36 :Root;
  }
  grp :group {
    a @37 :UInt16;
    b @38 :Text;
  }
  i32Default @39 :Int32 = 42;
  textDefault @40 :Text = "default";
  f64Default @41 :Float64 = -1.5;
  kindDefault @42 :Kind = two;
}
