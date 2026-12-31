// Reads one segment given as hex with nesting limit argv[2] and prints the canonical words or the
// error, then whether a copy into a MallocMessageBuilder succeeds.
// g++ -std=c++17 struct-list-nesting-oracle.c++ -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib \
//   -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -o struct-list-nesting-oracle
#include <capnp/any.h>
#include <capnp/message.h>
#include <kj/debug.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <vector>

int main(int argc, char** argv) {
  if (argc < 3) return 2;
  const char* hex = argv[1];
  size_t n = strlen(hex) / 2;
  std::vector<capnp::word> buf(n / 8);
  auto* bytes = reinterpret_cast<unsigned char*>(buf.data());
  for (size_t i = 0; i < n; i++) sscanf(hex + 2 * i, "%2hhx", &bytes[i]);
  capnp::ReaderOptions options;
  options.nestingLimit = atoi(argv[2]);
  kj::ArrayPtr<const capnp::word> segment = kj::arrayPtr(buf.data(), buf.size());
  capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&segment, 1), options);
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
    auto words = reader.getRoot<capnp::AnyStruct>().canonicalize();
    auto out = words.asBytes();
    printf("canonicalize ");
    for (auto b : out) printf("%02x", b);
    printf("\n");
  })) {
    printf("canonicalize error %s\n", e->getDescription().cStr());
  }
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
    printf("isCanonical %s\n", reader.isCanonical() ? "true" : "false");
  })) {
    printf("isCanonical error %s\n", e->getDescription().cStr());
  }
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
    capnp::MallocMessageBuilder builder;
    builder.setRoot(reader.getRoot<capnp::AnyPointer>());
    printf("copy ok\n");
  })) {
    printf("copy error %s\n", e->getDescription().cStr());
  }
  return 0;
}
