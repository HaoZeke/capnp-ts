@0xc0ffee1234567893;

# Each field and const here takes a name that capnpc-ts now also gives to a
# list reader.

struct Root {
  xs @0 :List(UInt32);
  xsLen @1 :UInt8;
  xsAt @2 :Text;
  blobs @3 :List(Data);

  const getBlobsLen :UInt16 = 4;
}
