// Reads one framed message given as hex with traversal limit argv[2] and nesting limit argv[3],
// with recoverable errors recorded, then canonicalizes its root. Prints "canon <hex>" or
// "canon THROW <description>", then the traversal budget left, then "rec <description>" for each
// recorded error.
// g++ -std=c++20 -I<capnp 1.6.1 source>/c++/src -I/opt/capnp/1.6.1/include \
//   canonical-small-limits-oracle.c++ -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib \
//   -lcapnp -lkj -o canonical-small-limits-oracle
#include <capnp/any.h>
#include <capnp/capability.h>
#include <capnp/message.h>
#include <capnp/serialize.h>
#include <kj/debug.h>
#include <kj/map.h>
#include <kj/mutex.h>
#include <kj/vector.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>
#include <vector>
// The budget left is read from the reader arena's ReadLimiter.
#define CAPNP_PRIVATE
#define private public
#include <capnp/arena.h>
#undef private

struct ArenaTag {
  typedef capnp::_::ReaderArena* (capnp::MessageReader::*type)();
  friend type get(ArenaTag);
};
template <typename Tag, typename Tag::type M>
struct Rob {
  friend typename Tag::type get(Tag) { return M; }
};
template struct Rob<ArenaTag, &capnp::MessageReader::arena>;

struct Recorder : public kj::ExceptionCallback {
  std::vector<std::string> records;
  void onRecoverableException(kj::Exception&& e) override {
    records.push_back(e.getDescription().cStr());
  }
};

int main(int argc, char** argv) {
  if (argc < 4) return 2;
  const char* hex = argv[1];
  size_t n = strlen(hex) / 2;
  std::vector<capnp::word> buf(n / 8);
  auto* bytes = reinterpret_cast<unsigned char*>(buf.data());
  for (size_t i = 0; i < n; i++) sscanf(hex + 2 * i, "%2hhx", &bytes[i]);
  capnp::ReaderOptions options;
  options.traversalLimitInWords = strtoull(argv[2], nullptr, 10);
  options.nestingLimit = atoi(argv[3]);
  Recorder recorder;
  capnp::FlatArrayMessageReader reader(kj::arrayPtr(buf.data(), buf.size()), options);
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
    auto words = reader.getRoot<capnp::AnyStruct>().canonicalize();
    std::string out;
    char t[3];
    for (auto c : words.asBytes()) {
      snprintf(t, sizeof t, "%02x", c);
      out += t;
    }
    printf("canon %s\n", out.c_str());
  })) {
    printf("canon THROW %s\n", e->getDescription().cStr());
  }
  printf("left %llu\n", (unsigned long long)(reader.*get(ArenaTag()))()->readLimiter.readLimit());
  for (auto& r : recorder.records) printf("rec %s\n", r.c_str());
}
