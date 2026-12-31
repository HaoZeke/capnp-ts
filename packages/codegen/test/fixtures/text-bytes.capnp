@0xc9df6602fbce435f;
struct T {
  t @0 :Text = "\xff";
  l @1 :List(Text) = ["\xfe", "ok"];
  u @2 :Text;
  d @3 :List(Int32) = [6, 7, 8];
  s @4 :List(Inner) = [(n = 1), (n = 2)];
  ll @5 :List(List(Text)) = [["a"], ["\xfd"]];
}
struct Inner { n @0 :Int32; }
const c :Text = "a\xffb";
