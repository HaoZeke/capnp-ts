@0xc0ffee1234567891;

# Each field, const and nested node here takes a name that capnpc-ts now also
# gives to an added accessor. Earlier capnpc-ts output for this file type-checks.

struct Item {
  n @0 :UInt32;
}

struct Root {
  items @0 :List(Item);
  itemsBuilder @1 :UInt32;
  itemsBuilderAt @2 :Text;
  label @3 :Text = "dflt";
  labelBytes @4 :Data;
  tags @5 :List(Text);
  tagsAtBytes @6 :Bool;
  nums @7 :List(UInt32);
  initFoo @8 :Text;
  foo @9 :Item;
  hasFoo @10 :Bool;
  fooBytes @11 :UInt8;
  parts @12 :List(Item);
  partsBuilder @13 :List(Item);
  title @14 :Text = "t";
  boxes @15 :List(Box(Item));

  const initNums :UInt32 = 7;
  const hasLabel :Bool = true;
  const disownLabel :Text = "d";
  const adoptLabel :Text = "a";
  const getNumsBuilder :UInt16 = 3;
  const labelDefault :List(UInt8) = [1, 2];
  const itemsShape :Text = "s";
  const titleDefault :Text = "u";

  struct Builder {
    union {
      a @0 :Void;
      b @1 :UInt8;
    }
  }
  struct Ptr {
    x @0 :UInt8;
  }
}

const greeting :Text = "hi";

struct GREETING {
  enum BYTES {
    one @0;
  }
}

struct Box(T) {
  v @0 :T;

  struct Builder {
    union {
      a @0 :Void;
      b @1 :Void;
    }
  }
}
