// C++ 1.6.1 oracle for totalSize / targetSize / canonicalize and the traversal budget they leave.
//
// stdin: one case per line, tab separated: <flat|seg> <hex> <traversalWords> <nestingLimit> <steps>
// where steps is a comma separated list of:
//   root       getRoot<AnyStruct>(), prints data words
//   total      getRoot<AnyStruct>().totalSize()
//   target     getRoot<AnyPointer>().targetSize()
//   canon      getRoot<AnyStruct>().canonicalize(), prints words
//   ptarget:i  getRoot<AnyStruct>().getPointerSection()[i].targetSize()
//   stotal:i   getRoot<AnyStruct>().getPointerSection()[i].getAs<AnyStruct>().totalSize()
//   ltotal:i   getRoot<AnyStruct>().getPointerSection()[i].getAs<AnyList>().totalSize()
//   etotal:i:j getRoot<AnyStruct>().getPointerSection()[i].getAs<AnyList>().as<List<AnyStruct>>()[j].totalSize()
//   ltarget:i:j getRoot<AnyStruct>().getPointerSection()[i].getAs<AnyList>().as<List<AnyPointer>>()[j].targetSize()
// stdout: one line per case, one tab separated field per step: "<step> <result> [left N]".
// The remaining budget is read from the reader arena's ReadLimiter, so the build uses the
// 1.6.1 source tree headers (for arena.h) only and links the installed 1.6.1 libraries:
//   g++ -std=c++20 -O1 -I<src>/c++/src message-size-oracle.c++ \
//     -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -o message-size-oracle
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>
#include <kj/common.h>
#include <kj/debug.h>
#include <kj/exception.h>
#include <kj/map.h>
#include <kj/mutex.h>
#include <kj/units.h>
#include <kj/vector.h>
#include <capnp/any.h>
#include <capnp/capability.h>
#include <capnp/layout.h>
#include <capnp/message.h>
#include <capnp/serialize.h>
#define CAPNP_PRIVATE
#define private public
#include <capnp/arena.h>
#undef private

// MessageReader::arena() is private; name it through an explicit instantiation.
struct ArenaTag {
  typedef capnp::_::ReaderArena* (capnp::MessageReader::*type)();
  friend type get(ArenaTag);
};
template <typename Tag, typename Tag::type M>
struct Rob {
  friend typename Tag::type get(Tag) { return M; }
};
template struct Rob<ArenaTag, &capnp::MessageReader::arena>;

static std::vector<capnp::word> fromHex(const std::string& hex) {
  size_t n = hex.size() / 2;
  std::vector<capnp::word> buf((n + 7) / 8);
  auto* bytes = reinterpret_cast<unsigned char*>(buf.data());
  for (size_t i = 0; i < n; i++) sscanf(hex.c_str() + 2 * i, "%2hhx", &bytes[i]);
  return buf;
}

static std::string clean(kj::StringPtr s) {
  std::string out(s.cStr(), s.size());
  for (char& c : out)
    if (c == '\n' || c == '\r' || c == '\t') c = ' ';
  return out;
}

static uint64_t left(capnp::MessageReader& r) {
  return (r.*get(ArenaTag()))()->readLimiter.readLimit();
}

static std::string sz(capnp::MessageSize s) {
  return std::to_string(s.wordCount) + " " + std::to_string(s.capCount);
}

static std::vector<std::string> split(const std::string& s, char sep) {
  std::vector<std::string> out;
  std::stringstream ss(s);
  std::string item;
  while (std::getline(ss, item, sep)) out.push_back(item);
  return out;
}

static std::string run(capnp::MessageReader& reader, const std::string& step) {
  auto parts = split(step, ':');
  const std::string& op = parts[0];
  auto field = [&]() {
    return reader.getRoot<capnp::AnyStruct>().getPointerSection()[std::stoul(parts[1])];
  };
  if (op == "root") {
    return std::to_string(reader.getRoot<capnp::AnyStruct>().getDataSection().size() / 8);
  } else if (op == "total") {
    return sz(reader.getRoot<capnp::AnyStruct>().totalSize());
  } else if (op == "target") {
    return sz(reader.getRoot<capnp::AnyPointer>().targetSize());
  } else if (op == "canon") {
    return std::to_string(reader.getRoot<capnp::AnyStruct>().canonicalize().size());
  } else if (op == "ptarget") {
    return sz(field().targetSize());
  } else if (op == "stotal") {
    return sz(field().getAs<capnp::AnyStruct>().totalSize());
  } else if (op == "ltotal") {
    return sz(field().getAs<capnp::AnyList>().totalSize());
  } else if (op == "etotal") {
    return sz(field().getAs<capnp::AnyList>().as<capnp::List<capnp::AnyStruct>>()[std::stoul(parts[2])].totalSize());
  } else if (op == "ltarget") {
    return sz(field().getAs<capnp::AnyList>().as<capnp::List<capnp::AnyPointer>>()[std::stoul(parts[2])].targetSize());
  }
  return "unknown";
}

int main() {
  std::ios::sync_with_stdio(false);
  std::string line;
  while (std::getline(std::cin, line)) {
    auto f = split(line, '\t');
    if (f.size() < 5) {
      std::cout << "bad\n";
      continue;
    }
    auto buf = fromHex(f[1]);
    capnp::ReaderOptions options;
    options.traversalLimitInWords = std::stoull(f[2]);
    options.nestingLimit = std::stoi(f[3]);
    auto steps = split(f[4], ',');
    std::string out;
    auto body = [&](capnp::MessageReader& reader) {
      for (size_t i = 0; i < steps.size(); i++) {
        std::string res;
        KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { res = run(reader, steps[i]); })) {
          res = "error " + clean(e->getDescription());
        }
        if (i > 0) out += "\t";
        out += steps[i] + " " + res + " [left " + std::to_string(left(reader)) + "]";
      }
    };
    KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
      if (f[0] == "seg") {
        kj::ArrayPtr<const capnp::word> seg = kj::arrayPtr(buf.data(), buf.size());
        capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&seg, 1), options);
        body(reader);
      } else {
        capnp::FlatArrayMessageReader reader(kj::arrayPtr(buf.data(), buf.size()), options);
        body(reader);
      }
    })) {
      out = "open error " + clean(e->getDescription());
    }
    std::cout << out << "\n";
  }
  return 0;
}
