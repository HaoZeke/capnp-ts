// Recorder for pointer-list-builder.test.ts. Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-list-builder.capnp
//   g++ -std=c++17 pointer-list-builder-oracle.c++ pointer-list-builder.capnp.c++ -I. -lcapnp -lkj
#include "pointer-list-builder.capnp.h"
#include <capnp/message.h>
#include <capnp/serialize.h>
#include <kj/debug.h>
#include <kj/encoding.h>
#include <iostream>

static void hex(const char* label, capnp::MessageBuilder& b) {
  auto words = capnp::messageToFlatArray(b);
  std::cout << label << " " << kj::encodeHex(words.asBytes()).cStr() << std::endl;
}

int main() {
  capnp::MallocMessageBuilder src;
  auto items = src.initRoot<New>().initItems(2);
  items[0].setName("a");
  items[0].setId(1);
  items[1].setName("bb");
  items[1].setId(2);
  hex("src", src);

  capnp::MallocMessageBuilder b;
  b.setRoot(src.getRoot<New>().asReader());
  auto names = b.getRoot<Old>().getNames();
  auto reader = names.asReader();
  std::cout << "size " << reader.size() << std::endl;
  for (auto t: reader) std::cout << "elem " << t.cStr() << std::endl;
  std::cout << "builder0 " << names[0].cStr() << std::endl;

  capnp::MallocMessageBuilder copy;
  copy.initRoot<Old>().setNames(reader);
  hex("copy", copy);

  names.set(1, "zz");
  hex("set", b);
  for (auto t: b.getRoot<Old>().getNames().asReader()) std::cout << "after " << t.cStr() << std::endl;
  return 0;
}
