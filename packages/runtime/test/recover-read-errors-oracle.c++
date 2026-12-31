// Recorder for recover-read-errors.test.ts: reads struct, Text, Data and
// Interface fields of Holder (pointer-kinds.capnp) whose pointer fails a check
// other than its kind: far pointer failures, an object past the segment end,
// the traversal limit, the nesting limit and a capability index past the
// capability table. It also reads a capability behind a far or double-far
// pointer. Each read runs through DynamicStruct::Reader::get ("dyn")
// and the generated getter ("gen") with a kj::ExceptionCallback that records
// recoverable errors, and without it ("sdyn", "sgen").
// Build against Cap'n Proto 1.6.1:
//   capnp compile -oc++ pointer-kinds.capnp
//   g++ -std=c++20 recover-read-errors-oracle.c++ pointer-kinds.capnp.c++ -I. \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o recover-read-errors-oracle
//   ./recover-read-errors-oracle > golden/recover-read-errors-161.txt
// Lines are SETUP<TAB>field<TAB>case<TAB>segment hex<TAB>traversal limit<TAB>nesting limit<TAB>cap table size,
// then RESULT<TAB>field<TAB>case<TAB>op<TAB>OK<TAB>value[<TAB>REC description @ file:line]...
// or ...<TAB>ERR<TAB>description. A PROBE line gives the least traversal
// limit at which the recovering "dyn" and "gen" reads record what they record
// without a limit and a 1 word list read after them still succeeds.
#include "pointer-kinds.capnp.h"
#include <capnp/capability.h>
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <kj/encoding.h>
#include <cstdint>
#include <iostream>
#include <string>
#include <vector>

using capnp::DynamicStruct;
using capnp::DynamicValue;

static std::string escape(kj::StringPtr s) {
  std::string out;
  for (char c : s) {
    if (c == '\0') out += "\\x00"; else out += c;
  }
  return out;
}

static std::string structDescribe(Inner::Reader s) {
  return "struct(a=" + std::to_string(s.getA()) + ",t=" + escape(s.getT()) + ")";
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
      return capnp::ClientHook::from(v.as<capnp::DynamicCapability>())->isNull() ? "cap(null)" : "cap";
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

static const char* FIELDS[] = {"s", "t", "d", "i", "sd", "td", "dd"};
static const int SLOTS[] = {0, 3, 4, 5, 7, 8, 9};
static const char* CASES[] = {"valid", "far-seg", "far-oob", "dfar-seg", "dfar-pad", "dfar-oob",
                              "body-oob", "far-body-oob", "traversal", "far-traversal", "depth", "depth-null",
                              "cap-index", "cap-notable", "far-cap", "dfar-cap"};

// Root at word 1, Holder h at words 3..16, the probe list body at word 17.
static const int H = 3;
static const int PROBE = 17;

struct Shape {
  std::vector<uint64_t> words;
  int nesting = 64;
  bool traversalAtBase = false;
  int capTable = 1;
};

// The pointer for a valid value of the field's type, written at word `at`, with its body from `body`.
static uint64_t validPointer(char type, std::vector<uint64_t>& w, int at, int body) {
  if (type == 's') {
    w[body] = 77;
    w[body + 1] = listPtr(0, 2, 3);
    w[body + 2] = 'i' | ('n' << 8);
    return structPtr(body - at - 1, 1, 1);
  }
  if (type == 'i') return capPtr(0);
  w[body] = 'A';
  return listPtr(body - at - 1, 2, 2);
}

static bool build(const std::string& f, const std::string& c, Shape& out) {
  char type = f[0] == 'i' ? 'i' : f[0] == 's' ? 's' : 't';
  int slot = 0;
  for (int k = 0; k < 7; k++) if (f == FIELDS[k]) slot = H + SLOTS[k];
  std::vector<uint64_t> w(32, 0);
  w[0] = structPtr(0, 0, 2);
  w[1] = structPtr(1, 0, 14);
  w[H + 1] = listPtr(PROBE - (H + 1) - 1, 2, 8);
  w[PROBE] = 0x65626f7270ULL;
  const int B = 18;
  if ((c == "cap-index" || c == "cap-notable") && type != 'i') return false;
  if (c == "valid") {
    w[slot] = validPointer(type, w, slot, B);
  } else if (c == "far-seg") {
    w[slot] = farPtr(B, false, 9);
  } else if (c == "far-oob") {
    w[slot] = farPtr(1000, false, 0);
  } else if (c == "dfar-seg") {
    w[slot] = farPtr(B, true, 0);
    w[B] = farPtr(0, false, 9);
    w[B + 1] = type == 's' ? structPtr(0, 1, 1) : type == 'i' ? capPtr(0) : listPtr(0, 2, 2);
  } else if (c == "dfar-pad") {
    w[slot] = farPtr(B, true, 0);
    w[B] = structPtr(5, 0, 0);
    w[B + 1] = type == 's' ? structPtr(0, 1, 1) : type == 'i' ? capPtr(0) : listPtr(0, 2, 2);
  } else if (c == "dfar-oob") {
    w[slot] = farPtr(31, true, 0);
  } else if (c == "body-oob") {
    w[slot] = type == 's' || type == 'i' ? structPtr(31 - slot - 1, 1, 1) : listPtr(31 - slot - 1, 2, 9);
  } else if (c == "far-body-oob") {
    w[slot] = farPtr(31, false, 0);
    w[31] = type == 's' || type == 'i' ? structPtr(0, 1, 1) : listPtr(0, 2, 9);
  } else if (c == "traversal") {
    w[slot] = validPointer(type, w, slot, B);
    out.traversalAtBase = true;
  } else if (c == "far-traversal") {
    w[slot] = farPtr(B, false, 0);
    w[B] = validPointer(type, w, B, B + 1);
    out.traversalAtBase = true;
  } else if (c == "depth") {
    w[slot] = validPointer(type, w, slot, B);
    out.nesting = 2;
  } else if (c == "far-cap") {
    w[slot] = farPtr(B, false, 0);
    w[B] = capPtr(0);
  } else if (c == "dfar-cap") {
    w[slot] = farPtr(B, true, 0);
    w[B] = farPtr(0, false, 0);
    w[B + 1] = capPtr(0);
  } else if (c == "depth-null") {
    out.nesting = 2;
  } else if (c == "cap-index") {
    w[slot] = capPtr(5);
  } else if (c == "cap-notable") {
    w[slot] = capPtr(0);
    out.capTable = 0;
  }
  out.words = w;
  return true;
}

static std::string read(Holder::Reader h, const std::string& f, bool dyn) {
  if (dyn) return describe(DynamicStruct::Reader(h).get(f));
  if (f == "s") return structDescribe(h.getS());
  if (f == "sd") return structDescribe(h.getSd());
  if (f == "t") return "text(" + escape(h.getT()) + ")";
  if (f == "td") return "text(" + escape(h.getTd()) + ")";
  if (f == "d") return "data(" + std::string(kj::encodeHex(h.getD()).cStr()) + ")";
  if (f == "dd") return "data(" + std::string(kj::encodeHex(h.getDd()).cStr()) + ")";
  KJ_FAIL_ASSERT("no generated read");
}

struct Run {
  std::string out;
  std::vector<std::string> recs;
  bool probeOk = false;
};

// Read field `f` and then, when `probe`, the 1 word probe list.
static Run run(const Shape& shape, const std::string& f, bool dyn, bool recover, uint64_t limit, bool probe) {
  kj::ArrayPtr<const capnp::word> seg(reinterpret_cast<const capnp::word*>(shape.words.data()), shape.words.size());
  kj::ArrayPtr<const capnp::word> segs[1] = {seg};
  capnp::ReaderOptions options;
  options.traversalLimitInWords = limit;
  options.nestingLimit = shape.nesting;
  capnp::SegmentArrayMessageReader reader(kj::arrayPtr(segs, 1), options);
  auto slots = kj::heapArrayBuilder<kj::Maybe<kj::Own<capnp::ClientHook>>>(shape.capTable);
  for (int k = 0; k < shape.capTable; k++) {
    slots.add(capnp::ClientHook::from(capnp::Capability::Client(capnp::newBrokenCap("slot"))));
  }
  capnp::ReaderCapabilityTable table(slots.finish());
  Run r;
  if (!recover) {
    try {
      auto root = reader.getRoot<Root>();
      if (shape.capTable > 0) root = table.imbue(root);
      r.out = "OK\t" + read(root.getH(), f, dyn);
    } catch (kj::Exception& e) {
      r.out = "ERR\t" + escape(e.getDescription());
    }
    return r;
  }
  Recorder rec;
  try {
    auto root = reader.getRoot<Root>();
    if (shape.capTable > 0) root = table.imbue(root);
    auto h = root.getH();
    r.out = "OK\t" + read(h, f, dyn);
    for (auto& s : rec.recs) r.out += "\tREC " + s;
    r.recs = rec.recs;
    if (probe) {
      size_t before = rec.recs.size();
      auto l = h.getL();
      r.probeOk = rec.recs.size() == before && l.size() == 8 && l[0] == 'p';
    }
  } catch (kj::Exception& e) {
    r.out = "THROW\t" + escape(e.getDescription());
  }
  return r;
}

// The least traversal limit at which the root and h read without an error.
static uint64_t baseLimit(const Shape& shape) {
  for (uint64_t limit = 0; limit < 256; limit++) {
    kj::ArrayPtr<const capnp::word> seg(reinterpret_cast<const capnp::word*>(shape.words.data()), shape.words.size());
    kj::ArrayPtr<const capnp::word> segs[1] = {seg};
    capnp::ReaderOptions options;
    options.traversalLimitInWords = limit;
    capnp::SegmentArrayMessageReader reader(kj::arrayPtr(segs, 1), options);
    Recorder rec;
    try {
      reader.getRoot<Root>().getH();
    } catch (kj::Exception&) {
      continue;
    }
    if (rec.recs.empty()) return limit;
  }
  KJ_FAIL_ASSERT("no base limit");
}

int main() {
  for (auto fC : FIELDS) {
    std::string f = fC;
    for (auto cC : CASES) {
      std::string c = cC;
      Shape shape;
      if (!build(f, c, shape)) continue;
      uint64_t limit = shape.traversalAtBase ? baseLimit(shape) : 1024;
      std::string hex = kj::encodeHex(kj::arrayPtr(reinterpret_cast<const kj::byte*>(shape.words.data()),
                                                   shape.words.size() * 8)).cStr();
      std::string id = f + "\t" + c;
      std::cout << "SETUP\t" << id << "\t" << hex << "\t" << limit << "\t" << shape.nesting << "\t"
                << shape.capTable << "\n";
      for (auto op : {"dyn", "gen", "sdyn", "sgen"}) {
        std::string o = op;
        bool dyn = o == "dyn" || o == "sdyn";
        if (!dyn && f == "i") continue;
        Run r = run(shape, f, dyn, o == "dyn" || o == "gen", limit, false);
        std::cout << "RESULT\t" << id << "\t" << o << "\t" << r.out << "\n";
      }
      if (shape.nesting < 64 || shape.traversalAtBase) continue;
      for (auto op : {"dyn", "gen"}) {
        std::string o = op;
        if (o == "gen" && f == "i") continue;
        auto want = run(shape, f, o == "dyn", true, limit, false).recs;
        uint64_t least = 0;
        for (; least < 256; least++) {
          Run r = run(shape, f, o == "dyn", true, least, true);
          if (r.probeOk && r.recs == want) break;
        }
        std::cout << "PROBE\t" << id << "\t" << o << "\t" << least << "\n";
      }
    }
  }
}
