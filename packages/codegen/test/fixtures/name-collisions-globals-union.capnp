@0xc41173e13b9279dd;

# Top-level union structs named after the globals that generated modules
# refer to, and consts named undefined and globalThis.

struct Array { union { a @0 :Void; b @1 :UInt32; } }
struct BigInt { union { a @0 :Void; b @1 :UInt32; } }
struct Error { union { a @0 :Void; b @1 :UInt32; } }
struct Infinity { union { a @0 :Void; b @1 :UInt32; } }
struct NaN { union { a @0 :Void; b @1 :UInt32; } }
struct Object { union { a @0 :Void; b @1 :UInt32; } }
struct Uint8Array { union { a @0 :Void; b @1 :UInt32; } }
const undefined :UInt32 = 7;
const globalThis :UInt32 = 8;

annotation blob(*) :Data;
const bytes :Data = 0x"0102" $blob(0x"03");
const greeting :Text = "hi";
const notANumber :Float64 = nan;
const positive :Float32 = inf;
const negative :Float64 = -inf;
const nothing :Void = void;

struct Holder {
  nums @0 :List(UInt32);
  big @1 :Int64 = -5;
  bigs @2 :List(Int64);
  label @3 :Text = "dflt";
  blob @4 :Data = 0x"0a0b";
  blobs @5 :List(Data);
  voids @6 :List(Void);
  ratio @7 :Float32 = nan;
  floor @8 :Float64 = -inf;
}

struct Box(Uint8Array) {
  blob @0 :Data;
  value @1 :Uint8Array;
}

interface Svc { call @0 () -> (); }
interface Sub extends(Svc) { more @0 () -> (); }
