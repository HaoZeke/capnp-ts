@0xc3a1f00d5e7b9001;

# Writer and reader schemas for the schema evolution matrix.

struct OldScalars { a @0 :UInt32; }
struct NewScalars {
  a @0 :UInt32;
  e @1 :Int16 = -3;
  c @2 :Bool = true;
  d @3 :Float32 = 1.5;
  b @4 :UInt64 = 42;
  f @5 :Float64 = -0.25;
  t @6 :Text = "dflt";
  p @7 :Inner;
  l @8 :List(UInt16) = [7, 8];
}
struct Inner { x @0 :UInt32 = 9; }

struct OldPtrs { t @0 :Text; }
struct NewPtrs { t @0 :Text; u @1 :Text = "u"; n @2 :UInt8 = 5; }

struct DataAsText { v @0 :Data; }
struct TextAsData { v @0 :Text; }
struct BytesList { v @0 :List(UInt8); }

struct LU8 { v @0 :List(UInt8); }
struct LU16 { v @0 :List(UInt16); }
struct LU32 { v @0 :List(UInt32); }
struct LU64 { v @0 :List(UInt64); }
struct LF32 { v @0 :List(Float32); }
struct LF64 { v @0 :List(Float64); }
struct LBool { v @0 :List(Bool); }
struct LVoid { v @0 :List(Void); }
struct LText { v @0 :List(Text); }
struct LData { v @0 :List(Data); }
struct LListU8 { v @0 :List(List(UInt8)); }

struct SU8 { a @0 :UInt8; b @1 :UInt8 = 3; }
struct SU16 { a @0 :UInt16; b @1 :UInt16 = 3; }
struct SU32 { a @0 :UInt32; b @1 :UInt64 = 3; t @2 :Text = "st"; }
struct SU64 { a @0 :UInt64; b @1 :UInt64 = 3; }
struct SF32 { a @0 :Float32; b @1 :Float32 = 2.5; }
struct SBool { a @0 :Bool; b @1 :Bool = true; }
struct SText { t @0 :Text; n @1 :UInt32 = 11; }
struct SData { t @0 :Data; n @1 :UInt32 = 11; }
struct SListU8 { t @0 :List(UInt8); n @1 :UInt32 = 11; }
struct SVoid { n @0 :UInt32 = 11; t @1 :Text = "sv"; }
struct SWide { a @0 :UInt32; t @1 :Text; c @2 :UInt64; u @3 :Text; }
struct SPtrOnly { t @0 :Text; }
struct SDataOnly { a @0 :UInt64; }

struct LSU8 { v @0 :List(SU8); }
struct LSU16 { v @0 :List(SU16); }
struct LSU32 { v @0 :List(SU32); }
struct LSU64 { v @0 :List(SU64); }
struct LSF32 { v @0 :List(SF32); }
struct LSBool { v @0 :List(SBool); }
struct LSText { v @0 :List(SText); }
struct LSData { v @0 :List(SData); }
struct LSListU8 { v @0 :List(SListU8); }
struct LSVoid { v @0 :List(SVoid); }
struct LSWide { v @0 :List(SWide); }
struct LSPtrOnly { v @0 :List(SPtrOnly); }
struct LSDataOnly { v @0 :List(SDataOnly); }
struct LOldScalars { v @0 :List(OldScalars); }
struct LNewScalars { v @0 :List(NewScalars); }
