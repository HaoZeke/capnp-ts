// Recorder for recover-pointer-kinds.test.ts: reads each non-list pointer
// field of Holder holding each pointer kind, near, behind a far pointer and
// behind a double-far pointer, through DynamicStruct::Reader::get ("dyn") and
// the generated getter ("gen"). With a kj::ExceptionCallback that records
// recoverable errors and carries on, and without one ("sdyn", "sgen").
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 recover-pointer-kinds-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o recover-pointer-kinds-oracle
//   ./recover-pointer-kinds-oracle --setup > golden/recover-pointer-kinds-161.txt
// SETUP lines hold the flat message in hex. Each RESULT line is
// case<TAB>value or ERR<TAB>recorded errors, as description @ file:line.
#include "pointer-kinds.capnp.h"
#include <capnp/any.h>
#include <capnp/capability.h>
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/orphan.h>
#include <capnp/serialize.h>
#include <kj/encoding.h>
#include <iostream>
#include <string>
#include <vector>

using capnp::AnyPointer;
using capnp::AnyStruct;
using capnp::DynamicStruct;
using capnp::DynamicValue;

static const char* FIELDS[] = {"s", "t", "d", "i", "a", "sd", "td", "dd"};
static const int SLOTS[] = {0, 3, 4, 5, 6, 7, 8, 9};
static const char* KINDS[] = {"null", "struct", "list", "clist", "cap",
                              "far-struct", "far-list", "dfar-struct", "dfar-list", "list-nonul", "list-empty"};

static std::string escape(kj::StringPtr s) {
  std::string out;
  for (char c : s) {
    if (c == '\0') out += "\\x00"; else out += c;
  }
  return out;
}

static std::string capDescribe(kj::Own<capnp::ClientHook> hook) {
  return hook->isNull() ? "cap(null)" : "cap";
}

static std::string structDescribe(Inner::Reader s) {
  return "struct(a=" + std::to_string(s.getA()) + ",t=" + std::string(s.getT().cStr()) + ")";
}

static std::string describe(DynamicValue::Reader v) {
  switch (v.getType()) {
    case DynamicValue::STRUCT:
      return structDescribe(v.as<Inner>());
    case DynamicValue::TEXT:
      return "text(" + escape(v.as<capnp::Text>()) + ")";
    case DynamicValue::DATA:
      return "data(" + std::string(kj::encodeHex(v.as<capnp::Data>()).cStr()) + ")";
    case DynamicValue::CAPABILITY:
      return capDescribe(capnp::ClientHook::from(v.as<capnp::DynamicCapability>()));
    case DynamicValue::ANY_POINTER:
      return "any";
    default:
      return "other";
  }
}

class Recorder: public kj::ExceptionCallback {
public:
  std::vector<std::string> recs;
  void onRecoverableException(kj::Exception&& e) override {
    recs.push_back(escape(e.getDescription()) + " @ " + e.getFile() + ":" + std::to_string(e.getLine()));
  }
};

struct Builder {
  capnp::MallocMessageBuilder mb;
  Builder(uint first, bool fixed)
      : mb(first, fixed ? capnp::AllocationStrategy::FIXED_SIZE
                        : capnp::AllocationStrategy::GROW_HEURISTICALLY) {}
};

static void fillInner(AnyStruct::Builder s) {
  s.getDataSection()[0] = (kj::byte)77;
  s.getPointerSection()[0].setAs<capnp::Text>("in");
}

// Fill `p` with pointer kind `kind`. Far kinds rely on a full current segment.
static void fill(Builder& b, AnyPointer::Builder p, const std::string& kind) {
  auto orphanage = b.mb.getOrphanage();
  if (kind == "null") return;
  if (kind == "struct" || kind == "far-struct") {
    fillInner(p.initAsAnyStruct(1, 1));
  } else if (kind == "list" || kind == "far-list") {
    auto l = p.initAs<capnp::List<uint8_t>>(2);
    l.set(0, 65);
    l.set(1, 0);
  } else if (kind == "list-nonul") {
    auto l = p.initAs<capnp::List<uint8_t>>(2);
    l.set(0, 65);
    l.set(1, 66);
  } else if (kind == "list-empty") {
    p.initAs<capnp::List<uint8_t>>(0);
  } else if (kind == "clist") {
    auto l = p.initAs<capnp::List<Inner>>(1);
    l[0].setA(77);
    l[0].setT("in");
  } else if (kind == "cap") {
    p.setAs<capnp::Capability>(capnp::Capability::Client(capnp::newBrokenCap("oracle")));
  } else if (kind == "dfar-struct" || kind == "dfar-list") {
    auto segsBefore = b.mb.getSegmentsForOutput().size();
    capnp::Orphan<AnyPointer> dummy;
    auto finish = [&]() {
      auto segs = b.mb.getSegmentsForOutput();
      KJ_ASSERT(segs.size() == segsBefore + 1);
      size_t used = segs[segs.size() - 1].size();
      size_t cap = b.mb.getSegmentsForOutput()[0].size();
      if (cap > used) {
        auto filler = orphanage.newOrphan<capnp::Data>((cap - used) * 8);
        KJ_ASSERT(b.mb.getSegmentsForOutput()[segs.size() - 1].size() == cap);
      }
    };
    if (kind == "dfar-struct") {
      auto o = orphanage.newOrphan<Inner>();
      o.get().setA(77);
      o.get().setT("in");
      finish();
      p.adopt(kj::mv(o));
    } else {
      auto o = orphanage.newOrphan<capnp::List<uint8_t>>(2);
      o.get().set(0, 65);
      o.get().set(1, 0);
      finish();
      p.adopt(kj::mv(o));
    }
  }
}

static void skeleton(Builder& b) {
  auto root = b.mb.initRoot<Root>();
  root.initH();
}

static size_t skeletonWords() {
  Builder b(4096, false);
  skeleton(b);
  return b.mb.getSegmentsForOutput()[0].size();
}

static std::string read(Holder::Reader h, const std::string& f, bool dyn) {
  if (dyn) return describe(DynamicStruct::Reader(h).get(f));
  if (f == "s") return structDescribe(h.getS());
  if (f == "sd") return structDescribe(h.getSd());
  if (f == "t") return "text(" + escape(h.getT()) + ")";
  if (f == "td") return "text(" + escape(h.getTd()) + ")";
  if (f == "d") return "data(" + std::string(kj::encodeHex(h.getD()).cStr()) + ")";
  if (f == "dd") return "data(" + std::string(kj::encodeHex(h.getDd()).cStr()) + ")";
  if (f == "a") {
    h.getA();
    return "any";
  }
  KJ_FAIL_ASSERT("no generated read");
}

int main(int argc, char** argv) {
  bool setup = argc > 1 && std::string(argv[1]) == "--setup";
  size_t skWords = skeletonWords();
  for (int target = 0; target < 8; target++) {
    std::string f = FIELDS[target];
    for (auto kindC : KINDS) {
      std::string kind = kindC;
      bool far = kind.rfind("far", 0) == 0 || kind.rfind("dfar", 0) == 0;
      Builder b(far ? skWords : 4096, far);
      skeleton(b);
      auto hAny = b.mb.getRoot<AnyStruct>().getPointerSection()[0].getAs<AnyStruct>();
      fill(b, hAny.getPointerSection()[SLOTS[target]], kind);
      auto flat = capnp::messageToFlatArray(b.mb);
      std::string id = f + "\t" + kind;
      if (setup) std::cout << "SETUP\t" << id << "\t" << kj::encodeHex(flat.asBytes()).cStr() << "\n";
      for (auto op : {"dyn", "gen", "sdyn", "sgen"}) {
        std::string o = op;
        bool dyn = o == "dyn" || o == "sdyn";
        bool recover = o == "dyn" || o == "gen";
        if (!dyn && f == "i") continue;
        capnp::FlatArrayMessageReader reader(flat);
        auto slots = kj::heapArrayBuilder<kj::Maybe<kj::Own<capnp::ClientHook>>>(1);
        slots.add(capnp::ClientHook::from(capnp::Capability::Client(capnp::newBrokenCap("slot"))));
        capnp::ReaderCapabilityTable table(slots.finish());
        auto h = table.imbue(reader.getRoot<Root>()).getH();
        std::string out;
        if (recover) {
          Recorder rec;
          try {
            out = "OK\t" + read(h, f, dyn);
          } catch (kj::Exception& e) {
            out = "THROW\t" + escape(e.getDescription());
          }
          for (auto& r : rec.recs) out += "\tREC " + r;
        } else {
          try {
            out = "OK\t" + read(h, f, dyn);
          } catch (kj::Exception& e) {
            out = "ERR\t" + escape(e.getDescription());
          }
        }
        std::cout << (setup ? "RESULT\t" : "") << id << "\t" << o << "\t" << out << "\n";
      }
    }
  }
}
