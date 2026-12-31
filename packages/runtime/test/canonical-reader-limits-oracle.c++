// Reads one segment given as hex with traversal limit argv[2] and nesting limit argv[3], then runs
// each step in argv[4..] on the same reader: "canon" (AnyStruct canonicalize, prints the word
// count), "iscanon" (isCanonical), "copy" (setRoot of the root into a MallocMessageBuilder),
// "child" (root pointer 0 as a struct, prints its data words) or "root" (getRoot<AnyStruct>,
// prints its data words). Prints one line per step.
// g++ -std=c++17 canonical-reader-limits-oracle.c++ -I/opt/capnp/1.6.1/include \
//   -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -o canonical-reader-limits-oracle
#include <capnp/any.h>
#include <capnp/message.h>
#include <kj/debug.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>
#include <vector>

int main(int argc, char** argv) {
  if (argc < 5) return 2;
  const char* hex = argv[1];
  size_t n = strlen(hex) / 2;
  std::vector<capnp::word> buf(n / 8);
  auto* bytes = reinterpret_cast<unsigned char*>(buf.data());
  for (size_t i = 0; i < n; i++) sscanf(hex + 2 * i, "%2hhx", &bytes[i]);
  capnp::ReaderOptions options;
  options.traversalLimitInWords = strtoull(argv[2], nullptr, 10);
  options.nestingLimit = atoi(argv[3]);
  kj::ArrayPtr<const capnp::word> segment = kj::arrayPtr(buf.data(), buf.size());
  capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&segment, 1), options);
  for (int a = 4; a < argc; a++) {
    std::string step = argv[a];
    KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
      if (step == "canon") {
        printf("canon %zu\n", reader.getRoot<capnp::AnyStruct>().canonicalize().size());
      } else if (step == "iscanon") {
        printf("iscanon %d\n", (int)reader.isCanonical());
      } else if (step == "copy") {
        capnp::MallocMessageBuilder builder;
        builder.setRoot(reader.getRoot<capnp::AnyStruct>());
        printf("copy ok\n");
      } else if (step == "child") {
        auto child = reader.getRoot<capnp::AnyStruct>().getPointerSection()[0].getAs<capnp::AnyStruct>();
        printf("child %zu\n", child.getDataSection().size() / 8);
      } else {
        printf("root %zu\n", reader.getRoot<capnp::AnyStruct>().getDataSection().size() / 8);
      }
    })) {
      printf("%s error %s\n", step.c_str(), e->getDescription().cStr());
    }
  }
  return 0;
}
