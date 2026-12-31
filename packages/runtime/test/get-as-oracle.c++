// Recorder for get-as.test.ts: reads the AnyPointer field `a` of Holder
// (pointer-kinds.capnp) through DynamicStruct::Reader::get, then reads its
// target with AnyPointer::Reader::getAs<T>() for each pointer type T, with a
// kj::ExceptionCallback that records recoverable errors ("rec") and without it
// ("strict").
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 get-as-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o get-as-oracle
//   ./get-as-oracle > golden/get-as-161.txt
// Lines are SETUP<TAB>case<TAB>flat bytes in hex, then
// RESULT<TAB>case<TAB>mode<TAB>target<TAB>OK<TAB>value or ERR<TAB>description,
// followed by REC<TAB>description @ file:line for each recorded error.
// PTR lines read the field with the generated Holder::Reader::getA() under a
// nesting limit of 64 ("def") or 1, as Inner (fields a and t) and as Text:
// PTR<TAB>case<TAB>limit<TAB>mode<TAB>target<TAB>result, then REC entries.
// The case "other" is a pointer word of kind 3 with nonzero upper bits.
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

// A NUL in a description is written as \0.
static std::string describe(const kj::Exception& e) {
  std::string out;
  for (char c : e.getDescription()) out += c == '\0' ? std::string("\\0") : std::string(1, c);
  return out;
}

class Recorder: public kj::ExceptionCallback {
public:
  std::vector<std::string> recs;
  void onRecoverableException(kj::Exception&& e) override {
    recs.push_back(describe(e) + " @ " + e.getFile() + ":" + std::to_string(e.getLine()));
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

static const char* CASES[] = {"null", "struct", "text", "bytes", "u32", "bits",
                              "ptrs", "composite", "cap", "far-oob"};
static const char* TARGETS[] = {"Inner", "Text", "Data", "List(UInt32)", "List(Inner)",
                                "Iface", "AnyPointer"};

// Root struct at word 1 with 14 pointers, so field `a` (pointer 6) is word 7.
static const int A = 7;
static const int BODY = 15;

static std::vector<uint64_t> build(const std::string& c) {
  std::vector<uint64_t> w(19, 0);
  w[0] = structPtr(0, 0, 14);
  if (c == "struct") {
    w[A] = structPtr(BODY - A - 1, 1, 0);
    w[BODY] = 42;
  } else if (c == "text") {
    w[A] = listPtr(BODY - A - 1, 2, 3);
    w[BODY] = 0x6968;
  } else if (c == "bytes") {
    w[A] = listPtr(BODY - A - 1, 2, 2);
    w[BODY] = 0x6261;
  } else if (c == "u32") {
    w[A] = listPtr(BODY - A - 1, 4, 2);
    w[BODY] = 7 | ((uint64_t)9 << 32);
  } else if (c == "bits") {
    w[A] = listPtr(BODY - A - 1, 1, 3);
    w[BODY] = 5;
  } else if (c == "ptrs") {
    w[A] = listPtr(BODY - A - 1, 6, 1);
  } else if (c == "composite") {
    w[A] = listPtr(BODY - A - 1, 7, 2);
    w[BODY] = structPtr(1, 1, 1);
    w[BODY + 1] = 11;
  } else if (c == "cap") {
    w[A] = 3;
  } else if (c == "far-oob") {
    w[A] = farPtr(BODY, false, 0);
    w[BODY] = structPtr(100, 1, 0);
  } else if (c == "other") {
    w[A] = 7;
  }
  return w;
}

static std::string hex(kj::ArrayPtr<const kj::byte> b) {
  return kj::encodeHex(b).cStr();
}

static std::string read(AnyPointer::Reader a, const std::string& target) {
  if (target == "Inner") return "struct(a=" + std::to_string(a.getAs<Inner>().getA()) + ")";
  if (target == "Text") return "text(" + hex(a.getAs<capnp::Text>().asBytes()) + ")";
  if (target == "Data") return "data(" + hex(a.getAs<capnp::Data>()) + ")";
  if (target == "List(UInt32)") {
    std::string out = "list(";
    for (auto v : a.getAs<capnp::List<uint32_t>>()) out += std::to_string(v) + ",";
    return out + ")";
  }
  if (target == "List(Inner)") {
    std::string out = "list(";
    for (auto v : a.getAs<capnp::List<Inner>>()) out += std::to_string(v.getA()) + ",";
    return out + ")";
  }
  if (target == "Iface") {
    a.getAs<Iface>();
    return "cap";
  }
  switch (a.getPointerType()) {
    case capnp::PointerType::NULL_: return "any(null)";
    case capnp::PointerType::STRUCT: return "any(struct)";
    case capnp::PointerType::LIST: return "any(list)";
    case capnp::PointerType::CAPABILITY: return "any(cap)";
  }
  return "other";
}

template <typename F>
static std::string attempt(F f) {
  std::string out;
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { out = "OK\t" + f(); })) {
    out = "ERR\t" + describe(*e);
  }
  return out;
}

int main() {
  // Registers the broken capability factory a capability read needs.
  capnp::ReaderCapabilityTable capTable(kj::Array<kj::Maybe<kj::Own<capnp::ClientHook>>>(nullptr));
  for (const char* c : CASES) {
    auto w = build(c);
    kj::ArrayPtr<const capnp::word> words(reinterpret_cast<const capnp::word*>(w.data()), w.size());
    std::cout << "SETUP\t" << c << "\t"
              << hex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(w.data()), w.size() * 8)) << "\n";
    for (const char* mode : {"strict", "rec"}) {
      for (const char* target : TARGETS) {
        capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&words, 1));
        auto h = reader.getRoot<Holder>();
        std::cout << "RESULT\t" << c << "\t" << mode << "\t" << target << "\t";
        auto get = [&]() {
          return read(DynamicStruct::Reader(h).get("a").as<AnyPointer>(), target);
        };
        if (std::string(mode) == "rec") {
          Recorder rec;
          std::cout << attempt(get);
          for (auto& r : rec.recs) std::cout << "\tREC\t" << r;
        } else {
          std::cout << attempt(get);
        }
        std::cout << "\n";
      }
    }
  }
  std::vector<std::string> ptrCases(std::begin(CASES), std::end(CASES));
  ptrCases.push_back("other");
  for (auto& c : ptrCases) {
    auto w = build(c);
    kj::ArrayPtr<const capnp::word> words(reinterpret_cast<const capnp::word*>(w.data()), w.size());
    if (c == "other") {
      std::cout << "SETUP\t" << c << "\t"
                << hex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(w.data()), w.size() * 8)) << "\n";
    }
    for (const char* limit : {"def", "1"}) {
      for (const char* mode : {"strict", "rec"}) {
        for (const char* target : {"Inner", "Text"}) {
          capnp::ReaderOptions opts;
          if (std::string(limit) == "1") opts.nestingLimit = 1;
          capnp::SegmentArrayMessageReader reader(kj::arrayPtr(&words, 1), opts);
          std::cout << "PTR\t" << c << "\t" << limit << "\t" << mode << "\t" << target << "\t";
          auto get = [&]() -> std::string {
            auto a = reader.getRoot<Holder>().getA();
            if (std::string(target) == "Text") return "text(" + hex(a.getAs<capnp::Text>().asBytes()) + ")";
            auto inner = a.getAs<Inner>();
            return "struct(a=" + std::to_string(inner.getA()) + ",t=" + hex(inner.getT().asBytes()) + ")";
          };
          if (std::string(mode) == "rec") {
            Recorder rec;
            std::cout << attempt(get);
            for (auto& r : rec.recs) std::cout << "\tREC\t" << r;
          } else {
            std::cout << attempt(get);
          }
          std::cout << "\n";
        }
      }
    }
  }
}
