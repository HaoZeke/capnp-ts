// Records the FlatArrayMessageReader error for each frame given as hex on the command line.
// g++ -std=c++17 segment-table-oracle.c++ -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib \
//   -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -o segment-table-oracle
#include <capnp/serialize.h>
#include <kj/exception.h>
#include <stdio.h>
#include <string.h>
#include <vector>

int main(int argc, char** argv) {
  for (int a = 1; a < argc; a++) {
    const char* hex = argv[a];
    size_t n = strlen(hex) / 2;
    std::vector<capnp::word> buf((n + 7) / 8);
    auto* bytes = reinterpret_cast<unsigned char*>(buf.data());
    for (size_t i = 0; i < n; i++) sscanf(hex + 2 * i, "%2hhx", &bytes[i]);
    KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
      capnp::FlatArrayMessageReader reader(kj::arrayPtr(buf.data(), buf.size()));
    })) {
      printf("%s\n", e->getDescription().cStr());
    } else {
      printf("ok\n");
    }
  }
  return 0;
}
