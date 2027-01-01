// Recorder for far-pad.test.ts: has, DynamicStruct has and getPointerType on
// fields of Holder (pointer-kinds.capnp) that are far pointers, under a
// traversal limit, with a kj::ExceptionCallback that records recoverable
// errors ("rec") and without it ("strict"). Each read follows the far pointer
// and charges its landing pad.
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 far-pad-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o far-pad-oracle
//   ./far-pad-oracle > golden/far-pad-161.txt
// Lines are SETUP<TAB>case<TAB>segment 0 in hex<TAB>segment 1 in hex, then
// RESULT<TAB>case<TAB>mode<TAB>path<TAB>limit<TAB>outcome, followed by
// REC<TAB>description @ file:line for each recorded error. The outcome has one
// letter per read (T or F for has, s or n for the pointer type), then "err"
// when a read throws.
#include "pointer-kinds.capnp.h"
#include <capnp/dynamic.h>
#include <capnp/message.h>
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
static uint64_t farPtr(uint32_t pos, bool twice, uint32_t seg) {
  return (uint64_t)((pos << 3) | (twice ? 4 : 0) | 2) | ((uint64_t)seg << 32);
}

static std::string hex(const std::vector<uint64_t>& w) {
  return kj::encodeHex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(w.data()), w.size() * 8)).cStr();
}

static const char* PATHS[] = {"has", "dyn-has", "type"};

int main() {
  // Holder root with 14 pointers in segment 0; fields s (pointer 0) and
  // a (pointer 6) are far pointers into segment 1.
  for (const char* kase : {"single", "double"}) {
    bool twice = std::string(kase) == "double";
    std::vector<uint64_t> seg0(15, 0);
    std::vector<uint64_t> seg1;
    seg0[0] = structPtr(0, 0, 14);
    seg0[1] = farPtr(0, twice, 1);
    seg0[7] = farPtr(0, twice, 1);
    if (twice) {
      // Landing pad: a far pointer to word 2 of segment 1, then a struct tag.
      seg1 = {farPtr(2, false, 1), structPtr(0, 1, 0), 42};
    } else {
      seg1 = {structPtr(0, 1, 0), 42};
    }
    std::cout << "SETUP\t" << kase << "\t" << hex(seg0) << "\t" << hex(seg1) << "\n";
    kj::ArrayPtr<const capnp::word> segs[2] = {
        kj::arrayPtr(reinterpret_cast<const capnp::word*>(seg0.data()), seg0.size()),
        kj::arrayPtr(reinterpret_cast<const capnp::word*>(seg1.data()), seg1.size())};
    for (const char* mode : {"strict", "rec"}) {
      for (const char* path : PATHS) {
        for (uint64_t limit = 15; limit <= 20; limit++) {
          capnp::ReaderOptions o;
          o.traversalLimitInWords = limit;
          capnp::SegmentArrayMessageReader reader(kj::arrayPtr(segs, 2), o);
          kj::Maybe<Recorder> rec;
          if (std::string(mode) == "rec") rec.emplace();
          std::string out;
          KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
            auto h = reader.getRoot<Holder>();
            for (int i = 0; i < 3; i++) {
              if (std::string(path) == "has") {
                out += h.hasS() ? "T" : "F";  // codespell:ignore
              } else if (std::string(path) == "dyn-has") {
                out += DynamicStruct::Reader(h).has("s") ? "T" : "F";
              } else {
                auto t = DynamicStruct::Reader(h).get("a").as<AnyPointer>().getPointerType();
                out += t == capnp::PointerType::STRUCT ? "s" : t == capnp::PointerType::NULL_ ? "n" : "?";
              }
            }
          })) {
            (void)e;
            out += "err";
          }
          std::cout << "RESULT\t" << kase << "\t" << mode << "\t" << path << "\t" << limit << "\t" << out;
          KJ_IF_MAYBE(r, rec) {
            for (auto& s : r->recs) std::cout << "\tREC\t" << s;
          }
          std::cout << "\n";
        }
      }
    }
  }
}
