// Reads the list fields of fixtures/list-builders.capnp through the Cap'n
// Proto C++ 1.6.1 generated reader, as getX().size() and getX()[i], strict and
// with a kj::ExceptionCallback that records recoverable errors.
// Input on stdin: the hex of a flat message with its segment table, here
// CPP_ALL of list-builders.test.ts after a one-segment table. Each case is that message, then
// the message with the pointer of field `to` replaced by the pointer of field
// `from`, for every pair, where only field `to` is read.
// Output: fixtures/list-readers-161.txt.
// With the argument "once", each list is opened once and read through that
// one List<T>::Reader, and the Text and List(List(Int16)) fields are read too
// (Text as the hex of its bytes). Output: fixtures/list-readers-once-161.txt.
//   capnp compile -oc++ fixtures/list-builders.capnp
//   g++ -std=c++20 -I fixtures -I/opt/capnp/1.6.1/include list-readers-oracle.c++ \
//     fixtures/list-builders.capnp.c++ -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib \
//     -lcapnp -lkj -o list-readers-oracle
//   ./list-readers-oracle < message.hex > fixtures/list-readers-161.txt
//   ./list-readers-oracle once < message.hex > fixtures/list-readers-once-161.txt
#include "list-builders.capnp.h"
#include <capnp/serialize.h>
#include <kj/exception.h>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <functional>
#include <iostream>
#include <string>
#include <vector>

static std::string describe(const kj::Exception& e) {
  std::string s;
  for (char c : e.getDescription()) s += c == 0 ? std::string("\\0") : std::string(1, c);
  return s;
}

struct Recorder : public kj::ExceptionCallback {
  std::vector<std::string> seen;
  void onRecoverableException(kj::Exception&& e) override { seen.push_back(describe(e)); }
};

static std::string hexOf(const kj::byte* p, size_t n) {
  static const char* d = "0123456789abcdef";
  std::string s;
  for (size_t i = 0; i < n; i++) { s += d[p[i] >> 4]; s += d[p[i] & 15]; }
  return s;
}

static std::string bits32(float v) {
  if (std::isnan(v)) return "nan";
  uint32_t b; memcpy(&b, &v, 4);
  char buf[16]; snprintf(buf, sizeof buf, "%08x", b); return buf;
}

static std::string bits64(double v) {
  if (std::isnan(v)) return "nan";
  uint64_t b; memcpy(&b, &v, 8);
  char buf[24]; snprintf(buf, sizeof buf, "%016llx", (unsigned long long)b); return buf;
}

static bool once = false;

template <typename G, typename F>
static std::string items(G get, F fmt) {
  std::string s;
  if (once) {
    auto list = get();
    uint n = list.size();
    s = "n=" + std::to_string(n) + " [";
    for (uint i = 0; i < n; i++) { if (i) s += ","; s += fmt(list[i]); }
  } else {
    uint n = get().size();
    s = "n=" + std::to_string(n) + " [";
    for (uint i = 0; i < n; i++) { if (i) s += ","; s += fmt(get()[i]); }
  }
  return s + "]";
}

using R = Root::Reader;
using S = std::string;
// Pointer index of each field read here, from list-builders.capnp.
static const std::vector<std::pair<int, std::pair<const char*, std::function<S(R)>>>> FIELDS = {
  {0, {"voids", [](R r) { return items([r] { return r.getVoids(); }, [](capnp::Void) { return S("v"); }); }}},
  {1, {"bools", [](R r) { return items([r] { return r.getBools(); }, [](bool v) { return S(v ? "1" : "0"); }); }}},
  {2, {"i8s", [](R r) { return items([r] { return r.getI8s(); }, [](int8_t v) { return std::to_string(v); }); }}},
  {3, {"u16s", [](R r) { return items([r] { return r.getU16s(); }, [](uint16_t v) { return std::to_string(v); }); }}},
  {4, {"i32s", [](R r) { return items([r] { return r.getI32s(); }, [](int32_t v) { return std::to_string(v); }); }}},
  {5, {"u64s", [](R r) { return items([r] { return r.getU64s(); }, [](uint64_t v) { return std::to_string(v); }); }}},
  {6, {"f32s", [](R r) { return items([r] { return r.getF32s(); }, [](float v) { return bits32(v); }); }}},
  {7, {"f64s", [](R r) { return items([r] { return r.getF64s(); }, [](double v) { return bits64(v); }); }}},
  {8, {"colors", [](R r) { return items([r] { return r.getColors(); }, [](Color v) { return std::to_string((uint16_t)v); }); }}},
  {10, {"blobs", [](R r) { return items([r] { return r.getBlobs(); }, [](capnp::Data::Reader v) { return "d" + hexOf(v.begin(), v.size()); }); }}},
  {13, {"ints", [](R r) { return items([r] { return r.getInts(); }, [](int32_t v) { return std::to_string(v); }); }}},
};

static S nestedItems(capnp::List<int16_t>::Reader v) {
  S s = "[";
  for (uint i = 0; i < v.size(); i++) { if (i) s += ";"; s += std::to_string(v[i]); }
  return s + "]";
}

// Read only with "once".
static const std::vector<std::pair<int, std::pair<const char*, std::function<S(R)>>>> ONCE_FIELDS = {
  {9, {"texts", [](R r) { return items([r] { return r.getTexts(); }, [](capnp::Text::Reader v) { return "t" + hexOf(v.asBytes().begin(), v.size()); }); }}},
  {11, {"nested", [](R r) { return items([r] { return r.getNested(); }, nestedItems); }}},
};

// Reads every field, or only the field at pointer index `only`.
static void read(const std::string& name, const std::vector<capnp::word>& words, int only = -1) {
  auto fields = FIELDS;
  if (once) fields.insert(fields.end(), ONCE_FIELDS.begin(), ONCE_FIELDS.end());
  for (auto& [index, field] : fields) {
    if (only >= 0 && index != only) continue;
    for (int mode = 0; mode < 2; mode++) {
      auto attempt = [&]() {
        try {
          capnp::FlatArrayMessageReader reader(kj::arrayPtr(words.data(), words.size()));
          return field.second(reader.getRoot<Root>());
        } catch (kj::Exception& e) {
          return "err:" + describe(e);
        }
      };
      S res;
      if (mode == 0) {
        res = attempt();
      } else {
        Recorder rec;
        res = attempt() + " rec=[";
        for (size_t i = 0; i < rec.seen.size(); i++) res += (i ? "|" : "") + rec.seen[i];
        res += "]";
      }
      printf("%s %s %s %s\n", name.c_str(), field.first, mode ? "recover" : "strict", res.c_str());
    }
  }
}

int main(int argc, char** argv) {
  once = argc > 1 && std::string(argv[1]) == "once";
  std::string hex;
  std::cin >> hex;
  printf("message %s\n", hex.c_str());
  std::vector<capnp::word> msg(hex.size() / 16);
  auto* bytes = reinterpret_cast<kj::byte*>(msg.data());
  for (size_t i = 0; i < hex.size() / 2; i++) bytes[i] = std::stoi(hex.substr(i * 2, 2), nullptr, 16);
  read("base", msg);
  // Word 0 is the segment table and word 1 the root pointer.
  uint32_t lo; memcpy(&lo, bytes + 8, 4);
  uint16_t dw, pw; memcpy(&dw, bytes + 12, 2); memcpy(&pw, bytes + 14, 2);
  size_t ptrs = 2 + (int32_t)lo / 4 + dw;
  for (int to = 0; to < pw; to++) {
    for (int from = 0; from < pw; from++) {
      if (to == from) continue;
      auto c = msg;
      auto* p = reinterpret_cast<kj::byte*>(c.data());
      uint64_t w; memcpy(&w, p + (ptrs + from) * 8, 8);
      if (w != 0 && (w & 3) != 2) {
        int32_t off = ((int32_t)(uint32_t)w >> 2) + from - to;
        w = (w & 0xffffffff00000000ull) | (uint32_t)(off << 2) | (uint32_t)(w & 3);
      }
      memcpy(p + (ptrs + to) * 8, &w, 8);
      read(std::to_string(to) + "<" + std::to_string(from), c, to);
    }
  }
  return 0;
}
