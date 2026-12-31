// Prints the result of JsonCodec::decodeRaw at each maxNestingDepth for nested JSON arrays and objects.
// g++ -std=c++17 json-nesting-limit-oracle.c++ -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp-json -lcapnp -lkj
#include <capnp/compat/json.h>
#include <capnp/message.h>
#include <cstdio>
#include <string>
int main() {
  for (size_t limit : {0, 1, 2, 3}) {
    for (int depth = 0; depth <= 4; depth++) {
      for (bool obj : {true, false}) {
        std::string s;
        for (int i = 0; i < depth; i++) s += obj ? "{\"a\":" : "[";
        s += "1";
        for (int i = 0; i < depth; i++) s += obj ? "}" : "]";
        capnp::JsonCodec codec;
        codec.setMaxNestingDepth(limit);
        capnp::MallocMessageBuilder mb;
        auto root = mb.initRoot<capnp::JsonValue>();
        KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { codec.decodeRaw(kj::StringPtr(s.c_str()), root); })) {
          printf("%zu %s%d error %s\n", limit, obj ? "obj" : "arr", depth, e->getDescription().cStr());
        } else {
          printf("%zu %s%d ok\n", limit, obj ? "obj" : "arr", depth);
        }
      }
    }
  }
}
