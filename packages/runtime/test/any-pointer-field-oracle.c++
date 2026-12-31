// Recorder for any-pointer-field.test.ts: reads the AnyPointer field `a` of
// Holder (pointer-kinds.capnp) through DynamicStruct::Reader::get, with a
// kj::ExceptionCallback that records recoverable errors ("rec") and without it
// ("strict"). The get does not follow the pointer. getPointerType then follows
// far pointers without checking the target, and a strict getAs reads the
// target with its bounds check.
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 any-pointer-field-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o any-pointer-field-oracle
//   ./any-pointer-field-oracle > golden/any-pointer-field-161.txt
// Lines are SETUP<TAB>case<TAB>flat bytes in hex, then
// RESULT<TAB>case<TAB>mode<TAB>step<TAB>OK<TAB>value or ERR<TAB>description,
// followed by REC<TAB>description @ file:line for each recorded error.
#include "pointer-kinds.capnp.h"
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/serialize.h>
#include <kj/encoding.h>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

using capnp::AnyPointer;
using capnp::DynamicStruct;

class Recorder: public kj::ExceptionCallback {
public:
  std::vector<std::string> recs;
  void onRecoverableException(kj::Exception&& e) override {
    recs.push_back(std::string(e.getDescription().cStr()) + " @ " + e.getFile() + ":" + std::to_string(e.getLine()));
  }
};

static uint64_t structPtr(int64_t offset, uint16_t dwords, uint16_t pwords) {
  return (uint64_t)(uint32_t)(offset << 2) | ((uint64_t)dwords << 32) | ((uint64_t)pwords << 48);
}
static uint64_t listPtr(int64_t offset, uint32_t esize, uint32_t count) {
  return (uint64_t)(uint32_t)((offset << 2) | 1) | ((uint64_t)(esize | (count << 3)) << 32);
}
static uint64_t farPtr(uint32_t pos, bool twice, uint32_t seg) {
  return (uint64_t)((pos << 3) | (twice ? 4 : 0) | 2) | ((uint64_t)seg << 32);
}

static const char* CASES[] = {"null", "struct", "list", "cap", "oob-struct", "oob-list",
                              "far-oob-struct", "far-oob-list", "far-seg"};

// Root struct at word 1 with 14 pointers, so field `a` (pointer 6) is word 7.
static const int A = 7;
static const int BODY = 15;

static std::vector<uint64_t> build(const std::string& c) {
  std::vector<uint64_t> w(18, 0);
  w[0] = structPtr(0, 0, 14);
  if (c == "struct") {
    w[A] = structPtr(BODY - A - 1, 1, 0);
    w[BODY] = 42;
  } else if (c == "list") {
    w[A] = listPtr(BODY - A - 1, 2, 3);
    w[BODY] = 0x030201;
  } else if (c == "cap") {
    w[A] = 3;
  } else if (c == "oob-struct") {
    w[A] = structPtr(100, 1, 0);
  } else if (c == "oob-list") {
    w[A] = listPtr(100, 2, 8);
  } else if (c == "far-oob-struct") {
    w[A] = farPtr(BODY, false, 0);
    w[BODY] = structPtr(100, 1, 0);
  } else if (c == "far-oob-list") {
    w[A] = farPtr(BODY, false, 0);
    w[BODY] = listPtr(100, 2, 8);
  } else if (c == "far-seg") {
    w[A] = farPtr(0, false, 5);
  }
  return w;
}

static const char* typeName(capnp::PointerType t) {
  switch (t) {
    case capnp::PointerType::NULL_: return "null";
    case capnp::PointerType::STRUCT: return "struct";
    case capnp::PointerType::LIST: return "list";
    case capnp::PointerType::CAPABILITY: return "cap";
  }
  return "other";
}

template <typename F>
static std::string attempt(F f) {
  std::string out;
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { out = "OK\t" + f(); })) {
    out = std::string("ERR\t") + e->getDescription().cStr();
  }
  return out;
}

template <typename F>
static void step(const std::string& c, const char* mode, const char* name, F f) {
  std::cout << "RESULT\t" << c << "\t" << mode << "\t" << name << "\t";
  if (std::string(mode) == "rec") {
    Recorder rec;
    std::cout << attempt(f);
    for (auto& r : rec.recs) std::cout << "\tREC\t" << r;
  } else {
    std::cout << attempt(f);
  }
  std::cout << "\n";
}

int main() {
  for (const char* c : CASES) {
    auto w = build(c);
    kj::ArrayPtr<const capnp::word> words(reinterpret_cast<const capnp::word*>(w.data()), w.size());
    std::cout << "SETUP\t" << c << "\t"
              << kj::encodeHex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(w.data()), w.size() * 8)).cStr()
              << "\n";
    for (const char* mode : {"strict", "rec"}) {
      capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&words, 1));
      auto h = reader.getRoot<Holder>();
      step(c, mode, "get", [&]() {
        DynamicStruct::Reader(h).get("a").as<AnyPointer>();
        return std::string("any");
      });
      step(c, mode, "type", [&]() {
        return std::string(typeName(DynamicStruct::Reader(h).get("a").as<AnyPointer>().getPointerType()));
      });
      if (std::string(mode) == "strict") {
        step(c, mode, "as", [&]() {
          auto a = DynamicStruct::Reader(h).get("a").as<AnyPointer>();
          switch (a.getPointerType()) {
            case capnp::PointerType::STRUCT:
              return "struct(a=" + std::to_string(a.getAs<Inner>().getA()) + ")";
            case capnp::PointerType::LIST:
              return "list(" + std::to_string(a.getAs<capnp::List<uint8_t>>().size()) + ")";
            default:
              return std::string("skip");
          }
        });
      }
    }
  }
}
