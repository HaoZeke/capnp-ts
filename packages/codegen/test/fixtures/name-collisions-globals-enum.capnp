@0xf9c32a14e5bbe260;

# Top-level nodes, a const and a type parameter named after the globals that
# generated modules refer to. A module that refers to the global itself does
# not type-check or reads the enum instead.

enum Array { a @0; }
enum BigInt { a @0; }
enum Error { a @0; }
enum Infinity { a @0; }
enum NaN { a @0; }
enum Object { a @0; }
enum Uint8Array { a @0; }
const undefined :UInt32 = 7;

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
