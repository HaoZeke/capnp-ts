// Prints each case of list-recover.test.ts as a segment in hex, then reads it
// through the generated Holder reader, strict and with a kj::ExceptionCallback
// that records recoverable errors. Output: golden/list-recover-161.txt.
//   capnp compile -oc++ list-recover.capnp
//   g++ -std=c++20 list-recover-oracle.c++ list-recover.capnp.c++ -I. -I/opt/capnp/1.6.1/include \
//     -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -o list-recover-oracle
//   ./list-recover-oracle > golden/list-recover-161.txt
#include "list-recover.capnp.h"
#include <capnp/message.h>
#include <kj/debug.h>
#include <kj/exception.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <string>
#include <vector>

using namespace capnp;

struct Recorder : public kj::ExceptionCallback {
  std::vector<std::string> seen;
  void onRecoverableException(kj::Exception&& e) override { seen.push_back(e.getDescription().cStr()); }
};

struct Words {
  std::vector<uint64_t> w;
  size_t add(std::vector<uint64_t> ws) {
    size_t at = w.size();
    w.insert(w.end(), ws.begin(), ws.end());
    return at;
  }
  void list(size_t from, size_t to, uint64_t esize, uint64_t count) {
    w[from] = ((count << 3 | esize) << 32) | (uint32_t)(((int64_t)to - (int64_t)from - 1) << 2 | 1);
  }
  void strct(size_t from, size_t to, uint64_t dw, uint64_t pw) {
    w[from] = ((pw << 16 | dw) << 32) | (uint32_t)(((int64_t)to - (int64_t)from - 1) << 2);
  }
};

static uint64_t bytesWord(const char* s, size_t n) {
  uint64_t v = 0;
  memcpy(&v, s, n);
  return v;
}

static std::string hex(kj::ArrayPtr<const byte> b) {
  std::string out;
  char buf[3];
  for (auto x : b) { snprintf(buf, 3, "%02x", x); out += buf; }
  return out;
}

template <typename F>
static std::string field(F f) {
  std::string out;
  KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { out = f(); })) {
    out = std::string("err ") + e->getDescription().cStr();
  }
  return out;
}

static void readMode(const char* name, Words& m, Recorder* rec) {
  kj::ArrayPtr<const word> seg = kj::arrayPtr(reinterpret_cast<const word*>(m.w.data()), m.w.size());
  SegmentArrayMessageReader reader(kj::arrayPtr(&seg, 1));
  const char* modeName = rec ? "recover" : "strict";
  auto h = reader.getRoot<Holder>();
  auto emit = [&](const char* f, std::string v) {
    printf("%s %s %s: %s", name, modeName, f, v.c_str());
    if (rec && !rec->seen.empty()) {
      printf(" rec");
      for (auto& d : rec->seen) printf(" [%s]", d.c_str());
      rec->seen.clear();
    }
    printf("\n");
  };
  auto u32s = [](List<uint32_t>::Reader l) {
    std::string s = std::to_string(l.size()) + ":";
    for (auto v : l) s += std::to_string(v) + ",";
    return s;
  };
  emit("u32", field([&]() { return u32s(h.getU32()); }));
  emit("u32d", field([&]() { return u32s(h.getU32d()); }));
  emit("texts", field([&]() {
    auto l = h.getTexts();
    std::string s = std::to_string(l.size()) + ":";
    for (auto t : l) s += "t" + hex(t.asBytes()) + ",";
    return s;
  }));
  emit("name", field([&]() { return "t" + hex(h.getName().asBytes()); }));
  emit("inner", field([&]() {
    auto l = h.getInner();
    std::string s = std::to_string(l.size()) + ":";
    for (auto i : l) {
      s += "[";
      for (auto v : i) s += std::to_string(v) + ",";
      s += "],";
    }
    return s;
  }));
  emit("elems", field([&]() {
    auto l = h.getElems();
    std::string s = std::to_string(l.size()) + ":";
    for (auto e : l) s += "(" + std::to_string(e.getA()) + ",t" + hex(e.getT().asBytes()) + "),";
    return s;
  }));
  emit("root-as-u32", field([&]() { return u32s(reader.getRoot<List<uint32_t>>()); }));
}

static void readCase(const char* name, Words& m) {
  printf("case %s ", name);
  for (auto w : m.w) printf("%016llx", (unsigned long long)__builtin_bswap64(w));
  printf("\n");
  readMode(name, m, nullptr);
  Recorder rec;
  readMode(name, m, &rec);
}

static Words holder() {
  Words m;
  m.add({0, 0, 0, 0, 0, 0, 0});
  m.strct(0, 1, 0, 6);
  return m;
}

int main() {
  Words m;
  m = holder(); m.list(1, m.add({}), 3, 0); readCase("u32-empty-u16", m);
  m = holder(); m.list(1, m.add({0x0000000000020001ull}), 3, 2); readCase("u32-two-u16", m);
  m = holder(); m.strct(1, m.add({0x2a}), 1, 0); readCase("u32-struct", m);
  m = holder(); m.list(1, m.add({0x5}), 1, 3); readCase("u32-bool", m);
  m = holder(); m.list(2, m.add({0x0000000000020001ull}), 3, 2); readCase("u32d-two-u16", m);
  m = holder(); m.strct(2, m.add({0x2a}), 1, 0); readCase("u32d-struct", m);
  {
    m = holder();
    size_t l = m.add({0, 0, 0, 0});
    m.list(3, l, 6, 4);
    m.strct(l, m.add({0x2a}), 1, 0);
    m.list(l + 1, m.add({bytesWord("ab", 2)}), 2, 2);
    m.list(l + 2, m.add({bytesWord("ok\0", 3)}), 2, 3);
    m.list(l + 3, m.add({0x5}), 3, 1);
    readCase("texts-mixed", m);
  }
  m = holder(); m.list(3, m.add({0x0000000000020001ull}), 3, 2); readCase("texts-u16", m);
  m = holder(); m.strct(4, m.add({0x2a}), 1, 0); readCase("name-struct", m);
  m = holder(); m.list(4, m.add({bytesWord("ab", 2)}), 2, 2); readCase("name-nonul", m);
  m = holder(); m.list(4, m.add({0x5}), 3, 1); readCase("name-u16", m);
  {
    m = holder();
    size_t l = m.add({0, 0, 0});
    m.list(5, l, 6, 3);
    m.list(l, m.add({0x5}), 3, 1);
    m.list(l + 1, m.add({0x0201}), 2, 2);
    m.strct(l + 2, m.add({0x2a}), 1, 0);
    readCase("inner-mixed", m);
  }
  m = holder(); m.list(6, m.add({0x5}), 1, 3); readCase("elems-bool", m);
  {
    m = holder();
    size_t l = m.add({0, 0});
    m.list(6, l, 6, 2);
    m.list(l, m.add({bytesWord("hi\0", 3)}), 2, 3);
    readCase("elems-ptrlist", m);
  }
  {
    m = holder();
    size_t tag = m.add({0, 3, 0});
    m.list(6, tag, 7, 2);
    m.w[tag] = ((uint64_t)(1 << 16 | 1) << 32) | (1 << 2);
    m.strct(tag + 2, m.add({0x2a}), 1, 0);
    readCase("elems-text-struct", m);
  }
  m = holder(); m.w[1] = 3ull << 32 | 2; readCase("u32-far-missing", m);
  m = holder(); m.w[1] = 1000ull << 3 | 2; readCase("u32-far-oob", m);
  {
    m = holder();
    size_t pad = m.add({9ull << 32 | 2, 0});
    m.w[1] = (uint64_t)pad << 3 | 6;
    readCase("u32-dfar-missing", m);
  }
  {
    m = holder();
    size_t pad = m.add({0, 0});
    m.w[1] = (uint64_t)pad << 3 | 6;
    readCase("u32-dfar-pad", m);
  }
  {
    const uint64_t sizes[] = {1, 2, 4, 5, 6, 7};
    for (uint64_t es : sizes) {
      m = holder();
      m.list(1, m.w.size(), es, 100);
      std::string name = "u32-oob-e" + std::to_string(es);
      readCase(name.c_str(), m);
    }
  }
  m = holder(); m.list(2, m.w.size(), 4, 100); readCase("u32d-oob", m);
  m = holder(); m.list(3, m.w.size(), 6, 100); readCase("texts-oob", m);
  m = holder(); m.list(4, m.w.size(), 2, 100); readCase("name-oob", m);
  {
    m = holder();
    size_t l = m.add({0});
    m.list(5, l, 6, 1);
    m.list(l, m.w.size(), 2, 100);
    readCase("inner-elem-oob", m);
  }
  {
    m = holder();
    size_t tag = m.add({0, 0, 0});
    m.list(6, tag, 7, 2);
    m.w[tag] = ((uint64_t)(1 << 16 | 1) << 32) | (5 << 2);
    readCase("elems-overrun", m);
  }
  {
    m = holder();
    size_t tag = m.add({0, 0, 0});
    m.list(6, tag, 7, 2);
    m.w[tag] = ((uint64_t)(2 << 3 | 2) << 32) | 1;
    readCase("elems-tag-list", m);
  }
  {
    m = holder();
    size_t tag = m.add({0, 0});
    m.list(6, tag, 7, 10);
    m.w[tag] = ((uint64_t)(1 << 16 | 1) << 32) | (5 << 2);
    readCase("elems-oob", m);
  }
  {
    m = holder();
    size_t tag = m.add({0, 7, 0});
    m.list(6, tag, 7, 2);
    m.w[tag] = ((uint64_t)(1 << 16 | 1) << 32) | (1 << 2);
    m.list(tag + 2, m.w.size(), 2, 100);
    readCase("elems-text-oob", m);
  }
  return 0;
}
