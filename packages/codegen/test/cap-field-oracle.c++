// Recorder for cap-field.test.ts: reads the Capability field `cp`, the Iface
// field `i` and the elements of the List(Capability) field `lcp` of S
// (fixtures/cap-field.capnp) through the C++ generated getters, with a
// kj::ExceptionCallback that records recoverable errors ("rec") and without it
// ("strict"). `cp` and `i` hold the same pointer word, and so does each
// element of `lcp`. The capability table holds `cap table size` broken
// capabilities.
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ fixtures/cap-field.capnp
//   g++ -std=c++20 -I fixtures -I/opt/capnp/1.6.1/include cap-field-oracle.c++ \
//     fixtures/cap-field.capnp.c++ -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o cap-field-oracle
//   ./cap-field-oracle > fixtures/cap-field-161.txt
// Lines are SETUP<TAB>case<TAB>cap table size<TAB>segment hex, then
// RESULT<TAB>case<TAB>mode<TAB>step<TAB>OK<TAB>value or ERR<TAB>description,
// followed by REC<TAB>description for each recorded error.
#include "cap-field.capnp.h"
#include <capnp/capability.h>
#include <capnp/message.h>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

class Recorder: public kj::ExceptionCallback {
public:
  std::vector<std::string> recs;
  void onRecoverableException(kj::Exception&& e) override {
    recs.push_back(e.getDescription().cStr());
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
static uint64_t capPtr(uint32_t index) { return 3 | ((uint64_t)index << 32); }

// Word 0 is the root pointer, the root struct (0 data words, 3 pointers) is at
// words 1 to 3, a 1-word struct body at word 4, a far landing pad holding
// cap(0) at word 5, a double-far pad at words 6 and 7, and the 1 element of
// `lcp` at word 8.
static const char* CASES[] = {"null", "cap0", "cap1", "cap0-nocaps", "struct", "list", "far", "dfar", "other"};
static const int BODY = 4, PAD = 5, DPAD = 6, ELEM = 8;

static uint64_t word(const std::string& c, int at) {
  if (c == "null") return 0;
  if (c == "cap0" || c == "cap0-nocaps") return capPtr(0);
  if (c == "cap1") return capPtr(1);
  if (c == "struct") return structPtr(BODY - (at + 1), 1, 0);
  if (c == "list") return listPtr(BODY - (at + 1), 2, 0);
  if (c == "far") return farPtr(PAD, false, 0);
  if (c == "dfar") return farPtr(DPAD, true, 0);
  return 7;
}

static std::vector<uint64_t> build(const std::string& c) {
  std::vector<uint64_t> seg(ELEM + 1, 0);
  seg[0] = structPtr(0, 0, 3);
  seg[1] = word(c, 1);
  seg[2] = word(c, 2);
  seg[3] = listPtr(ELEM - 4, 6, 1);
  seg[BODY] = 0x2a;
  seg[PAD] = capPtr(0);
  seg[DPAD] = farPtr(PAD, false, 0);
  seg[DPAD + 1] = capPtr(0);
  seg[ELEM] = word(c, ELEM);
  return seg;
}

static std::string hexOf(const std::vector<uint64_t>& seg) {
  static const char* d = "0123456789abcdef";
  std::string s;
  auto* p = reinterpret_cast<const uint8_t*>(seg.data());
  for (size_t i = 0; i < seg.size() * 8; i++) { s += d[p[i] >> 4]; s += d[p[i] & 15]; }
  return s;
}

static std::string describe(capnp::Capability::Client client, const std::vector<capnp::ClientHook*>& slots) {
  auto hook = capnp::ClientHook::from(kj::mv(client));
  if (hook->isNull()) return "cap(null)";
  for (size_t k = 0; k < slots.size(); k++) {
    if (hook.get() == slots[k]) return "cap(" + std::to_string(k) + ")";
  }
  return "cap(broken)";
}

int main() {
  for (const char* cC : CASES) {
    std::string c = cC;
    int capTable = c == "cap0-nocaps" ? 0 : 1;
    auto seg = build(c);
    std::cout << "SETUP\t" << c << "\t" << capTable << "\t" << hexOf(seg) << "\n";
    for (const char* mode : {"strict", "rec"}) {
      bool rec = std::string(mode) == "rec";
      for (const char* step : {"cp", "i", "lcp0"}) {
        kj::ArrayPtr<const capnp::word> segs[1] = {
            kj::arrayPtr(reinterpret_cast<const capnp::word*>(seg.data()), seg.size())};
        capnp::SegmentArrayMessageReader reader(kj::arrayPtr(segs, 1));
        auto builder = kj::heapArrayBuilder<kj::Maybe<kj::Own<capnp::ClientHook>>>(capTable);
        std::vector<capnp::ClientHook*> slots;
        for (int k = 0; k < capTable; k++) {
          auto hook = capnp::ClientHook::from(capnp::Capability::Client(capnp::newBrokenCap("slot")));
          slots.push_back(hook.get());
          builder.add(kj::mv(hook));
        }
        capnp::ReaderCapabilityTable table(builder.finish());
        std::string out;
        std::vector<std::string> recs;
        auto body = [&]() {
          auto s = table.imbue(reader.getRoot<S>());
          std::string st = step;
          if (st == "cp") out = "OK\t" + describe(s.getCp(), slots);
          else if (st == "i") out = "OK\t" + describe(s.getI(), slots);
          else out = "OK\t" + describe(s.getLcp()[0], slots);
        };
        if (rec) {
          Recorder r;
          KJ_IF_MAYBE(e, kj::runCatchingExceptions(body)) {
            out = std::string("ERR\t") + e->getDescription().cStr();
          }
          recs = r.recs;
        } else {
          KJ_IF_MAYBE(e, kj::runCatchingExceptions(body)) {
            out = std::string("ERR\t") + e->getDescription().cStr();
          }
        }
        std::cout << "RESULT\t" << c << "\t" << mode << "\t" << step << "\t" << out;
        for (auto& x : recs) std::cout << "\tREC\t" << x;
        std::cout << "\n";
      }
    }
  }
  return 0;
}
