@0xa1b2c3d4e5f60718;

struct Small { a @0 :UInt64; }
struct Wide { a @0 :UInt64; b @1 :UInt64; c @2 :UInt64; }
struct WithPtr { a @0 :UInt64; name @1 :Text; }
struct MorePtr { a @0 :UInt64; name @1 :Text; extra @2 :Text; }
struct PtrOnly { name @0 :Text; }
struct PtrMore { name @0 :Text; extra @1 :Text; }
struct ByteStruct { a @0 :UInt8; b @1 :UInt32; }
struct U16Struct { a @0 :UInt16; b @1 :UInt32; }
struct U32Struct { a @0 :UInt32; b @1 :UInt32; }
struct U64Struct { a @0 :UInt64; extra @1 :UInt64; }
struct TextStruct { name @0 :Text; code @1 :Int32; }
struct VoidStruct { a @0 :UInt32; }
struct BitStruct { a @0 :Bool; flag @1 :Bool; }

struct SmallHolder { items @0 :List(Small); blob @1 :Data; }
struct WideHolder { items @0 :List(Wide); blob @1 :Data; }
struct WithPtrHolder { items @0 :List(WithPtr); blob @1 :Data; }
struct MorePtrHolder { items @0 :List(MorePtr); blob @1 :Data; }
struct PtrOnlyHolder { items @0 :List(PtrOnly); blob @1 :Data; }
struct PtrMoreHolder { items @0 :List(PtrMore); blob @1 :Data; }
struct U8Holder { items @0 :List(UInt8); blob @1 :Data; }
struct ByteStructHolder { items @0 :List(ByteStruct); blob @1 :Data; }
struct U16Holder { items @0 :List(UInt16); blob @1 :Data; }
struct U16StructHolder { items @0 :List(U16Struct); blob @1 :Data; }
struct U32Holder { items @0 :List(UInt32); blob @1 :Data; }
struct U32StructHolder { items @0 :List(U32Struct); blob @1 :Data; }
struct U64Holder { items @0 :List(UInt64); blob @1 :Data; }
struct U64StructHolder { items @0 :List(U64Struct); blob @1 :Data; }
struct TextHolder { items @0 :List(Text); blob @1 :Data; }
struct TextStructHolder { items @0 :List(TextStruct); blob @1 :Data; }
struct VoidHolder { items @0 :List(Void); blob @1 :Data; }
struct VoidStructHolder { items @0 :List(VoidStruct); blob @1 :Data; }
struct BitHolder { items @0 :List(Bool); blob @1 :Data; }
struct BitStructHolder { items @0 :List(BitStruct); blob @1 :Data; }

struct NestSmall { inner @0 :List(Small); }
struct NestWide { inner @0 :List(Wide); }
struct NestSmallHolder { rows @0 :List(NestSmall); }
struct NestWideHolder { rows @0 :List(NestWide); }

struct MatrixSmall { rows @0 :List(List(Small)); }
struct MatrixWide { rows @0 :List(List(Wide)); }
