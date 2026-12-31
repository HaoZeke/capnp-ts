// Recorder for list-elements.test.ts: reads the elements of the List(Iface)
// field `li`, the cap field of each element of the List(CapHolder) field `lc`,
// the elements of the AnyPointer field `la` read as List(AnyPointer) and the AnyPointer field `a`
// of Holder (list-elements.capnp), with a kj::ExceptionCallback that records
// recoverable errors ("rec") and without it ("strict").
// `li` and `lc` are read through DynamicStruct::Reader and DynamicList::Reader.
// The schema compiler refuses List(AnyPointer), so `la` is an AnyPointer field
// read as AnyList and then as List<AnyPointer>::Reader, whose operator[] does
// not follow the element pointer.
// The capability table holds `cap table size` broken capabilities.
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ list-elements.capnp
//   g++ -std=c++20 list-elements-oracle.c++ list-elements.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o list-elements-oracle
//   ./list-elements-oracle > golden/list-elements-161.txt
// Lines are SETUP<TAB>case<TAB>nesting limit<TAB>cap table size<TAB>segment hex
// (one column per segment, "-" for an empty one), then
// RESULT<TAB>case<TAB>mode<TAB>step<TAB>OK<TAB>value or ERR<TAB>description,
// followed by REC<TAB>description @ file:line for each recorded error.
#include "list-elements.capnp.h"
#include <capnp/any.h>
#include <capnp/capability.h>
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <kj/encoding.h>
#include <cstdint>
#include <functional>
#include <iostream>
#include <string>
#include <vector>

using capnp::AnyPointer;
using capnp::DynamicCapability;
using capnp::DynamicList;
using capnp::DynamicStruct;
using capnp::DynamicValue;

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
static uint64_t capPtr(uint32_t index) { return 3 | ((uint64_t)index << 32); }

// Root struct at word 0 with 4 pointers at words 1 to 4. Bodies start at word 5.
static const int LI = 1, LA = 2, LC = 3, A = 4, B = 5;

struct Shape {
  std::vector<std::vector<uint64_t>> segs;
  int nesting = 64;
  int capTable = 1;
  std::vector<std::string> steps;
  std::vector<std::string> strictOnly;
};

static std::vector<std::string> range(const char* prefix, int n) {
  std::vector<std::string> out;
  for (int k = 0; k < n; k++) out.push_back(prefix + std::to_string(k));
  return out;
}

static const char* CASES[] = {
    "li-ptr", "li-ptr-nocaps", "li-comp", "lc",
    "a-far-empty", "a-dfar-empty", "a-dpad-empty", "la-far-empty", "la-dfar-empty",
    "a-bytes-depth", "la-bytes-depth", "a-far-bytes-depth", "a-struct-depth", "a-cap-depth",
    "la-oob", "la-far-unknown", "la-void-trav", "la-depth", "la-ok", "la-comp"};

static Shape build(const std::string& c) {
  Shape s;
  std::vector<uint64_t> w(24, 0);
  w[0] = structPtr(0, 0, 4);
  if (c == "li-ptr" || c == "li-ptr-nocaps") {
    // cap(0), cap(5), a struct, null, far to cap(0), double-far to cap(0).
    w[LI] = listPtr(B - LI - 1, 6, 6);
    w[B] = capPtr(0);
    w[B + 1] = capPtr(5);
    w[B + 2] = structPtr(-1, 0, 0);
    w[B + 4] = farPtr(14, false, 0);
    w[B + 5] = farPtr(15, true, 0);
    w[14] = capPtr(0);
    w[15] = farPtr(0, false, 0);
    w[16] = capPtr(0);
    if (c == "li-ptr-nocaps") s.capTable = 0;
    s.steps = range("li", 6);
  } else if (c == "li-comp") {
    // 2 elements of 1 data word and 1 pointer: cap(0) and cap(5).
    w[LI] = listPtr(B - LI - 1, 7, 4);
    w[B] = structPtr(2, 1, 1);
    w[B + 1] = 11;
    w[B + 2] = capPtr(0);
    w[B + 3] = 22;
    w[B + 4] = capPtr(5);
    s.steps = range("li", 2);
  } else if (c == "lc") {
    // CapHolder elements whose `i` is cap(0), cap(5), far to cap(0) and a struct.
    w[LC] = listPtr(B - LC - 1, 7, 4);
    w[B] = structPtr(4, 0, 1);
    w[B + 1] = capPtr(0);
    w[B + 2] = capPtr(5);
    w[B + 3] = farPtr(14, false, 0);
    w[B + 4] = structPtr(-1, 0, 0);
    w[14] = capPtr(0);
    s.steps = range("lc", 4);
  } else if (c == "a-far-empty") {
    w[A] = farPtr(0, false, 1);
    s.segs.push_back({});
    s.steps = {"a", "a-type", "a-has", "a-copy"};
  } else if (c == "a-dfar-empty") {
    w[A] = farPtr(14, true, 0);
    w[14] = farPtr(0, false, 1);
    w[15] = structPtr(0, 1, 0);
    s.segs.push_back({});
    s.steps = {"a", "a-type", "a-has", "a-copy"};
  } else if (c == "a-dpad-empty") {
    w[A] = farPtr(0, true, 1);
    s.segs.push_back({});
    s.steps = {"a", "a-type", "a-has", "a-copy"};
  } else if (c == "la-far-empty" || c == "la-dfar-empty") {
    w[LA] = listPtr(B - LA - 1, 6, 1);
    if (c == "la-far-empty") {
      w[B] = farPtr(0, false, 1);
    } else {
      w[B] = farPtr(14, true, 0);
      w[14] = farPtr(0, false, 1);
      w[15] = structPtr(0, 1, 0);
    }
    s.segs.push_back({});
    s.steps = {"la0", "la0-type"};
  } else if (c == "a-bytes-depth") {
    w[A] = listPtr(B - A - 1, 2, 3);
    w[B] = 0x004241;
    s.nesting = 1;
    s.steps = {"a-type", "a-u8", "a-text", "a-copy"};
  } else if (c == "a-far-bytes-depth") {
    w[A] = farPtr(14, false, 0);
    w[14] = listPtr(0, 2, 3);
    w[15] = 0x004241;
    s.nesting = 1;
    s.steps = {"a-type", "a-u8", "a-text", "a-copy"};
  } else if (c == "a-struct-depth" || c == "a-cap-depth") {
    w[A] = c == "a-cap-depth" ? capPtr(0) : structPtr(B - A - 1, 1, 0);
    w[B] = 42;
    s.nesting = 1;
    s.steps = {"a-type", "a-copy"};
  } else if (c == "la-bytes-depth") {
    w[LA] = listPtr(B - LA - 1, 6, 1);
    w[B] = listPtr(0, 2, 3);
    w[B + 1] = 0x004241;
    s.nesting = 2;
    s.steps = {"la0-type", "la0-u8", "la0-text", "la0-copy"};
  } else {
    w[LA] = listPtr(B - LA - 1, 6, 1);
    if (c == "la-oob") {
      w[B] = structPtr(100, 1, 0);
    } else if (c == "la-far-unknown") {
      w[B] = farPtr(0, false, 9);
    } else if (c == "la-void-trav") {
      w[B] = listPtr(0, 0, 0x1fffffff);
    } else if (c == "la-depth" || c == "la-ok") {
      w[B] = structPtr(0, 1, 0);
      w[B + 1] = 42;
      if (c == "la-depth") s.nesting = 2;
    } else if (c == "la-comp") {
      // 1 element of 1 data word and 1 pointer, which points to a struct.
      w[LA] = listPtr(B - LA - 1, 7, 3);
      w[B] = structPtr(1, 1, 1);
      w[B + 1] = 7;
      w[B + 2] = structPtr(0, 1, 0);
      w[B + 3] = 42;
    }
    s.steps = {"la0", "la0-type", "la0-as", "la0-size"};
    s.strictOnly = {"la0-as"};
  }
  s.segs.insert(s.segs.begin(), w);
  return s;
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

static std::string describeCap(DynamicValue::Reader v, const std::vector<capnp::ClientHook*>& slots) {
  auto hook = capnp::ClientHook::from(v.as<DynamicCapability>());
  if (hook->isNull()) return "cap(null)";
  for (size_t k = 0; k < slots.size(); k++) {
    if (hook.get() == slots[k]) return "cap(" + std::to_string(k) + ")";
  }
  return "cap(broken)";
}

static std::string anyAs(AnyPointer::Reader a) {
  switch (a.getPointerType()) {
    case capnp::PointerType::STRUCT:
      return "struct(a=" + std::to_string(a.getAs<Inner>().getA()) + ")";
    case capnp::PointerType::LIST:
      return "list(" + std::to_string(a.getAs<capnp::AnyList>().size()) + ")";
    default:
      return "skip";
  }
}

static std::string copyInto(AnyPointer::Reader a) {
  capnp::MallocMessageBuilder mb;
  auto dst = mb.initRoot<Holder>();
  DynamicStruct::Builder(dst).set("a", DynamicValue::Reader(a));
  return std::string("copied(") + typeName(dst.asReader().getA().getPointerType()) + ")";
}

static std::string sizeOf(AnyPointer::Reader a) {
  auto size = a.targetSize();
  return "words=" + std::to_string(size.wordCount) + ",caps=" + std::to_string(size.capCount);
}

static std::string stepValue(Holder::Reader h, const std::string& step,
                             const std::vector<capnp::ClientHook*>& slots) {
  DynamicStruct::Reader d(h);
  if (step.rfind("li", 0) == 0) {
    uint k = std::stoi(step.substr(2));
    return describeCap(d.get("li").as<DynamicList>()[k], slots);
  }
  if (step.rfind("lc", 0) == 0) {
    uint k = std::stoi(step.substr(2));
    return describeCap(d.get("lc").as<DynamicList>()[k].as<DynamicStruct>().get("i"), slots);
  }
  bool elem = step.rfind("la0", 0) == 0;
  auto any = [&]() { return elem ? h.getLa().getAs<capnp::AnyList>().as<capnp::List<AnyPointer>>()[0] : d.get("a").as<AnyPointer>(); };
  std::string op = step.substr(elem ? 3 : 1);
  if (op == "") {
    any();
    return "any";
  }
  if (op == "-type") return typeName(any().getPointerType());
  if (op == "-has") return d.has("a") ? "true" : "false";
  if (op == "-as") return anyAs(any());
  if (op == "-size") return sizeOf(any());
  if (op == "-u8") return "len=" + std::to_string(any().getAs<capnp::List<uint8_t>>().size());
  if (op == "-text") return std::string("text(") + any().getAs<capnp::Text>().cStr() + ")";
  if (op == "-copy") return copyInto(any());
  KJ_FAIL_ASSERT("unknown step", step);
}

static std::string segHex(const std::vector<uint64_t>& seg) {
  if (seg.empty()) return "-";
  return kj::encodeHex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(seg.data()), seg.size() * 8)).cStr();
}

int main() {
  for (const char* cC : CASES) {
    std::string c = cC;
    Shape s = build(c);
    std::cout << "SETUP\t" << c << "\t" << s.nesting << "\t" << s.capTable;
    for (auto& seg : s.segs) std::cout << "\t" << segHex(seg);
    std::cout << "\n";
    std::vector<kj::ArrayPtr<const capnp::word>> segs;
    for (auto& seg : s.segs) {
      segs.push_back(kj::arrayPtr(reinterpret_cast<const capnp::word*>(seg.data()), seg.size()));
    }
    for (const char* mode : {"strict", "rec"}) {
      bool rec = std::string(mode) == "rec";
      for (auto& step : s.steps) {
        if (rec && std::find(s.strictOnly.begin(), s.strictOnly.end(), step) != s.strictOnly.end()) continue;
        capnp::ReaderOptions options;
        options.nestingLimit = s.nesting;
        capnp::SegmentArrayMessageReader reader(kj::arrayPtr(segs.data(), segs.size()), options);
        auto builder = kj::heapArrayBuilder<kj::Maybe<kj::Own<capnp::ClientHook>>>(s.capTable);
        std::vector<capnp::ClientHook*> slots;
        for (int k = 0; k < s.capTable; k++) {
          auto hook = capnp::ClientHook::from(capnp::Capability::Client(capnp::newBrokenCap("slot")));
          slots.push_back(hook.get());
          builder.add(kj::mv(hook));
        }
        capnp::ReaderCapabilityTable table(builder.finish());
        std::string out;
        std::vector<std::string> recs;
        auto body = [&]() {
          auto h = reader.getRoot<Holder>();
          h = table.imbue(h);
          out = "OK\t" + stepValue(h, step, slots);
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
        for (auto& r : recs) std::cout << "\tREC\t" << r;
        std::cout << "\n";
      }
    }
  }
}
