// Prints the result of JsonCodec::decodeRaw at each maxNestingDepth, and at the default, for nested
// JSON arrays and objects.
// g++ -std=c++17 json-nesting-limit-oracle.c++ -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp-json -lcapnp -lkj
#include <capnp/compat/json.h>
#include <capnp/message.h>
#include <cstdio>
#include <string>
#include <vector>
int main() {
  // 99 stands for the default limit, 64, which a codec has before setMaxNestingDepth.
  for (size_t limit : {0, 1, 2, 3, 99}) {
    std::vector<int> depths = limit == 99 ? std::vector<int>{64, 65} : std::vector<int>{0, 1, 2, 3, 4};
    for (int depth : depths) {
      for (bool obj : {true, false}) {
        std::string s;
        for (int i = 0; i < depth; i++) s += obj ? "{\"a\":" : "[";
        s += "1";
        for (int i = 0; i < depth; i++) s += obj ? "}" : "]";
        capnp::JsonCodec codec;
        if (limit != 99) codec.setMaxNestingDepth(limit);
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
