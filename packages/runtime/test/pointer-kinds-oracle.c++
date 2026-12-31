// Recorder for pointer-kinds.test.ts: get, disown, adopt and a reader get on
// each pointer field and pointer list element kind of Holder, holding each
// pointer kind near, behind a far pointer and behind a double-far pointer.
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 pointer-kinds-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o pointer-kinds-oracle
//   ./pointer-kinds-oracle > golden/pointer-kinds-161.txt
// With --setup it also prints each message before the operation as
// SETUP<TAB>case<TAB>cap count<TAB>flat bytes in hex.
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
using capnp::DynamicList;
using capnp::DynamicStruct;
using capnp::DynamicValue;

static const char* FIELDS[] = {"s", "l", "ls", "t", "d", "i", "a", "sd", "td", "dd"};
static const char* ELEMS[] = {"ll", "lt", "ldd", "li"};
static const char* KINDS[] = {"null", "struct", "list", "clist", "cap",
                              "far-struct", "far-list", "dfar-struct", "dfar-list", "list-nonul", "list-empty"};

static std::string describe(DynamicValue::Reader v) {
  switch (v.getType()) {
    case DynamicValue::STRUCT: {
      auto s = v.as<DynamicStruct>();
      return "struct(a=" + std::to_string(s.get("a").as<uint64_t>()) + ",t=" +
             std::string(s.get("t").as<capnp::Text>().cStr()) + ")";
    }
    case DynamicValue::LIST:
      return "list(n=" + std::to_string(v.as<DynamicList>().size()) + ")";
    case DynamicValue::TEXT:
      return "text(" + std::string(v.as<capnp::Text>().cStr()) + ")";
    case DynamicValue::DATA:
      return "data(" + std::string(kj::encodeHex(v.as<capnp::Data>()).cStr()) + ")";
    case DynamicValue::CAPABILITY:
      return "cap";
    case DynamicValue::ANY_POINTER:
      return "any";
    default:
      return "other";
  }
}

struct Builder {
  capnp::MallocMessageBuilder mb;
  int caps = 0;
  Builder(uint first, bool fixed)
      : mb(first, fixed ? capnp::AllocationStrategy::FIXED_SIZE
                        : capnp::AllocationStrategy::GROW_HEURISTICALLY) {}
};

static void fillInner(AnyStruct::Builder s) {
  s.getDataSection()[0] = (kj::byte)77;
  s.getPointerSection()[0].setAs<capnp::Text>("in");
}

static void putCap(Builder& b, AnyPointer::Builder p) {
  p.setAs<capnp::Capability>(capnp::Capability::Client(capnp::newBrokenCap("oracle")));
  b.caps++;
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
    putCap(b, p);
  } else if (kind == "dfar-struct" || kind == "dfar-list") {
    auto segsBefore = b.mb.getSegmentsForOutput().size();
    capnp::Orphan<AnyPointer> dummy;
    if (kind == "dfar-struct") {
      auto o = orphanage.newOrphan<Inner>();
      o.get().setA(77);
      o.get().setT("in");
      auto segs = b.mb.getSegmentsForOutput();
      KJ_ASSERT(segs.size() == segsBefore + 1);
      size_t used = segs[segs.size() - 1].size();
      size_t cap = b.mb.getSegmentsForOutput()[0].size();
      if (cap > used) {
        auto filler = orphanage.newOrphan<capnp::Data>((cap - used) * 8);
        KJ_ASSERT(b.mb.getSegmentsForOutput()[segs.size() - 1].size() == cap);
      }
      p.adopt(kj::mv(o));
    } else {
      auto o = orphanage.newOrphan<capnp::List<uint8_t>>(2);
      o.get().set(0, 65);
      o.get().set(1, 0);
      auto segs = b.mb.getSegmentsForOutput();
      KJ_ASSERT(segs.size() == segsBefore + 1);
      size_t used = segs[segs.size() - 1].size();
      size_t cap = b.mb.getSegmentsForOutput()[0].size();
      if (cap > used) {
        auto filler = orphanage.newOrphan<capnp::Data>((cap - used) * 8);
        KJ_ASSERT(b.mb.getSegmentsForOutput()[segs.size() - 1].size() == cap);
      }
      p.adopt(kj::mv(o));
    }
  }
}

// Root, h and donor; element containers get 1 pointer element each.
static void skeleton(Builder& b) {
  auto root = b.mb.initRoot<Root>();
  auto h = root.initH();
  root.initDonor();
  h.initLl(1);
  h.initLt(1);
  h.initLdd(1);
  h.initLi(1);
  // The donor's element containers.
  root.getDonor().initLl(1);
  root.getDonor().initLt(1);
  root.getDonor().initLdd(1);
  root.getDonor().initLi(1);
}

static size_t skeletonWords() {
  Builder b(4096, false);
  skeleton(b);
  return b.mb.getSegmentsForOutput()[0].size();
}

static std::string hexFlat(capnp::MessageBuilder& mb) {
  auto words = capnp::messageToFlatArray(mb);
  return kj::encodeHex(words.asBytes()).cStr();
}

int main(int argc, char** argv) {
  bool setup = argc > 1 && std::string(argv[1]) == "--setup";
  size_t skWords = skeletonWords();
  for (int target = 0; target < 14; target++) {
    bool isElem = target >= 10;
    std::string tname = isElem ? std::string(ELEMS[target - 10]) + "[0]" : FIELDS[target];
    const char* fname = isElem ? ELEMS[target - 10] : FIELDS[target];
    for (auto kindC : KINDS) {
      std::string kind = kindC;
      for (auto op : {"get", "disown", "adopt", "rget"}) {
        bool far = kind.rfind("far", 0) == 0 || kind.rfind("dfar", 0) == 0;
        Builder b(far ? skWords : 4096, far);
        skeleton(b);
        auto rootAny = b.mb.getRoot<AnyStruct>();
        auto hAny = rootAny.getPointerSection()[0].getAs<AnyStruct>();
        auto donorAny = rootAny.getPointerSection()[1].getAs<AnyStruct>();
        AnyPointer::Builder slot =
            isElem ? hAny.getPointerSection()[target].getAs<capnp::AnyList>().as<capnp::List<AnyPointer>>()[0]
                   : hAny.getPointerSection()[target];
        fill(b, slot, kind);
        // Donor values go after the target so the far setup is not disturbed.
        {
          auto d = donorAny.as<Holder>();
          d.initS().setA(1);
          d.getS().setT("ds");
          d.initL(1).set(0, 9);
          d.initLs(1)[0].setA(2);
          d.setT("dt");
          d.setD(kj::heapArray<kj::byte>({0xab}));
          putCap(b, donorAny.getPointerSection()[5]);
          d.getA().initAs<Inner>().setA(3);
          d.initSd().setA(4);
          d.setTd("dtd");
          d.setDd(kj::heapArray<kj::byte>({0xcd}));
          d.getLl().init(0, 1).set(0, 7);
          d.getLt().set(0, "x");
          d.getLdd().set(0, kj::heapArray<kj::byte>({0xef}));
          putCap(b, donorAny.getPointerSection()[13].getAs<capnp::AnyList>().as<capnp::List<AnyPointer>>()[0]);
        }
        std::string id = tname + "\t" + kind + "\t" + op;
        if (setup) std::cout << "SETUP\t" << id << "\t" << b.caps << "\t" << hexFlat(b.mb) << "\n";
        std::string out;
        try {
          auto h = b.mb.getRoot<Root>().getH();
          auto hd = DynamicStruct::Builder(h);
          auto dd = DynamicStruct::Builder(b.mb.getRoot<Root>().getDonor());
          std::string o = op;
          if (o == "rget") {
            auto r = hd.asReader();
            out = "OK\t" + (isElem ? describe(r.get(fname).as<DynamicList>()[0])
                                    : describe(r.get(fname)));
          } else if (!isElem) {
            if (o == "get") {
              out = "OK\t" + describe(hd.get(fname).asReader());
            } else if (o == "disown") {
              auto orphan = hd.disown(fname);
              out = "OK\t" + (orphan.getType() == DynamicValue::ANY_POINTER
                                  ? std::string("any") : describe(orphan.getReader()));
            } else {
              hd.adopt(fname, dd.disown(fname));
              out = "OK\tadopted";
            }
            out += std::string("\thas=") + (hd.has(fname) ? "1" : "0");
          } else {
            auto list = hd.get(fname).as<DynamicList>();
            if (o == "get") {
              out = "OK\t" + describe(list[0].asReader());
            } else if (o == "disown") {
              auto orphan = list.disown(0);
              out = "OK\t" + describe(orphan.getReader());
            } else {
              auto dl = dd.get(fname).as<DynamicList>();
              list.adopt(0, dl.disown(0));
              out = "OK\tadopted";
            }
          }
        } catch (kj::Exception& e) {
          auto desc = e.getDescription();
          std::string escaped;
          for (char c : desc) {
            if (c == '\0') escaped += "\\x00"; else escaped += c;
          }
          out = "ERR\t" + escaped;
        }
        std::cout << (setup ? "RESULT\t" : "") << id << "\t" << out << "\n";
      }
    }
  }
}
