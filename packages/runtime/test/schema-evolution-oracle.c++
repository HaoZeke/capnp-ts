// Schema evolution oracle for Cap'n Proto C++ 1.6.1.
// Each line is `case|writer flat bytes in hex|what the reader schema sees`.
// With the argument `builder`, each line is
// `case|writer flat bytes in hex|result|canonical bytes after the write`, where
// the list is opened for writing with the reader schema and element 0 is set.
//
//   capnp compile -oc++ schema-evolution.capnp
//   g++ -std=c++17 -O2 schema-evolution-oracle.c++ schema-evolution.capnp.c++ -I. \
//     -I/opt/capnp/1.6.1/include -L/opt/capnp/1.6.1/lib \
//     -Wl,-rpath,/opt/capnp/1.6.1/lib -lcapnp -lkj -pthread -o oracle
//   ./oracle > golden/schema-evolution-161.txt
//   ./oracle builder > golden/schema-evolution-builder-161.txt
#include "schema-evolution.capnp.h"
#include <capnp/message.h>
#include <capnp/serialize.h>
#include <kj/exception.h>
#include <stdio.h>
#include <string.h>
#include <functional>
#include <string>
#include <vector>

using namespace capnp;

static std::string hexOf(kj::ArrayPtr<const kj::byte> b) {
  std::string s;
  char buf[3];
  for (auto c : b) {
    snprintf(buf, sizeof buf, "%02x", c);
    s += buf;
  }
  return s;
}

static std::string u(unsigned long long v) { return std::to_string(v); }
static std::string i(long long v) { return std::to_string(v); }

static std::string f32(float v) {
  uint32_t bits;
  memcpy(&bits, &v, 4);
  char buf[16];
  snprintf(buf, sizeof buf, "f%08x", bits);
  return buf;
}

static std::string f64(double v) {
  uint64_t bits;
  memcpy(&bits, &v, 8);
  char buf[24];
  snprintf(buf, sizeof buf, "d%016llx", (unsigned long long)bits);
  return buf;
}

static std::string txt(Text::Reader t) {
  std::string s = "\"";
  for (auto c : t) {
    char buf[5];
    if (c >= 0x20 && c < 0x7f && c != '"' && c != '\\') s += c;
    else {
      snprintf(buf, sizeof buf, "\\x%02x", (unsigned char)c);
      s += buf;
    }
  }
  return s + "\"";
}

static std::string dat(Data::Reader d) { return "0x" + hexOf(d); }

template <typename L, typename F>
static std::string list(L l, F f) {
  std::string s = "n=" + u(l.size()) + ":";
  for (uint k = 0; k < l.size(); k++) {
    if (k) s += ",";
    s += f(l[k]);
  }
  return s;
}

typedef std::function<std::string(kj::ArrayPtr<const word>)> Reader;

template <typename R>
static Reader readList(std::function<std::string(typename R::Reader)> f) {
  return [f](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return f(m.getRoot<R>());
  };
}

struct Named {
  const char* name;
  Reader read;
};

static std::vector<Named> listReaders() {
  return {
      {"LU8", readList<LU8>([](LU8::Reader r) { return list(r.getV(), [](uint8_t v) { return u(v); }); })},
      {"LU16", readList<LU16>([](LU16::Reader r) { return list(r.getV(), [](uint16_t v) { return u(v); }); })},
      {"LU32", readList<LU32>([](LU32::Reader r) { return list(r.getV(), [](uint32_t v) { return u(v); }); })},
      {"LU64", readList<LU64>([](LU64::Reader r) { return list(r.getV(), [](uint64_t v) { return u(v); }); })},
      {"LF32", readList<LF32>([](LF32::Reader r) { return list(r.getV(), f32); })},
      {"LF64", readList<LF64>([](LF64::Reader r) { return list(r.getV(), f64); })},
      {"LBool", readList<LBool>([](LBool::Reader r) { return list(r.getV(), [](bool v) { return u(v); }); })},
      {"LVoid", readList<LVoid>([](LVoid::Reader r) { return "n=" + u(r.getV().size()); })},
      {"LText", readList<LText>([](LText::Reader r) { return list(r.getV(), txt); })},
      {"LData", readList<LData>([](LData::Reader r) { return list(r.getV(), dat); })},
      {"LListU8", readList<LListU8>([](LListU8::Reader r) {
         return list(r.getV(), [](List<uint8_t>::Reader l) {
           return "[" + list(l, [](uint8_t v) { return u(v); }) + "]";
         });
       })},
      {"LSU8", readList<LSU8>([](LSU8::Reader r) {
         return list(r.getV(), [](SU8::Reader s) { return "{" + u(s.getA()) + "," + u(s.getB()) + "}"; });
       })},
      {"LSU16", readList<LSU16>([](LSU16::Reader r) {
         return list(r.getV(), [](SU16::Reader s) { return "{" + u(s.getA()) + "," + u(s.getB()) + "}"; });
       })},
      {"LSU32", readList<LSU32>([](LSU32::Reader r) {
         return list(r.getV(), [](SU32::Reader s) {
           return "{" + u(s.getA()) + "," + u(s.getB()) + "," + txt(s.getT()) + "}";
         });
       })},
      {"LSU64", readList<LSU64>([](LSU64::Reader r) {
         return list(r.getV(), [](SU64::Reader s) { return "{" + u(s.getA()) + "," + u(s.getB()) + "}"; });
       })},
      {"LSF32", readList<LSF32>([](LSF32::Reader r) {
         return list(r.getV(), [](SF32::Reader s) { return "{" + f32(s.getA()) + "," + f32(s.getB()) + "}"; });
       })},
      {"LSBool", readList<LSBool>([](LSBool::Reader r) {
         return list(r.getV(), [](SBool::Reader s) { return "{" + u(s.getA()) + "," + u(s.getB()) + "}"; });
       })},
      {"LSText", readList<LSText>([](LSText::Reader r) {
         return list(r.getV(), [](SText::Reader s) { return "{" + txt(s.getT()) + "," + u(s.getN()) + "}"; });
       })},
      {"LSData", readList<LSData>([](LSData::Reader r) {
         return list(r.getV(), [](SData::Reader s) { return "{" + dat(s.getT()) + "," + u(s.getN()) + "}"; });
       })},
      {"LSListU8", readList<LSListU8>([](LSListU8::Reader r) {
         return list(r.getV(), [](SListU8::Reader s) {
           return "{[" + list(s.getT(), [](uint8_t v) { return u(v); }) + "]," + u(s.getN()) + "}";
         });
       })},
      {"LSVoid", readList<LSVoid>([](LSVoid::Reader r) {
         return list(r.getV(), [](SVoid::Reader s) { return "{" + u(s.getN()) + "," + txt(s.getT()) + "}"; });
       })},
      {"LSPtrOnly", readList<LSPtrOnly>([](LSPtrOnly::Reader r) {
         return list(r.getV(), [](SPtrOnly::Reader s) { return "{" + txt(s.getT()) + "}"; });
       })},
      {"LSDataOnly", readList<LSDataOnly>([](LSDataOnly::Reader r) {
         return list(r.getV(), [](SDataOnly::Reader s) { return "{" + u(s.getA()) + "}"; });
       })},
  };
}

static std::string newScalars(NewScalars::Reader s) {
  return "{a=" + u(s.getA()) + ",e=" + i(s.getE()) + ",c=" + u(s.getC()) + ",d=" + f32(s.getD()) +
         ",b=" + u(s.getB()) + ",f=" + f64(s.getF()) + ",t=" + txt(s.getT()) +
         ",p.x=" + u(s.getP().getX()) + ",l=[" + list(s.getL(), [](uint16_t v) { return u(v); }) + "]}";
}

static float f32Bits(uint32_t b) {
  float v;
  memcpy(&v, &b, 4);
  return v;
}

static double f64Bits(uint64_t b) {
  double v;
  memcpy(&v, &b, 8);
  return v;
}

struct Writer {
  const char* name;
  std::function<void(MessageBuilder&)> build;
};

static std::vector<Writer> listWriters() {
  return {
      {"LU8", [](MessageBuilder& m) {
         auto l = m.initRoot<LU8>().initV(3);
         l.set(0, 1); l.set(1, 2); l.set(2, 0xfe);
       }},
      {"LU16", [](MessageBuilder& m) {
         auto l = m.initRoot<LU16>().initV(3);
         l.set(0, 0x1234); l.set(1, 0xcdef); l.set(2, 2);
       }},
      {"LU32", [](MessageBuilder& m) {
         auto l = m.initRoot<LU32>().initV(3);
         l.set(0, 0x12345678); l.set(1, 0xdeadbeef); l.set(2, 3);
       }},
      {"LU64", [](MessageBuilder& m) {
         auto l = m.initRoot<LU64>().initV(3);
         l.set(0, 0x0123456789abcdefull); l.set(1, 0xfedcba9876543210ull); l.set(2, 4);
       }},
      {"LF32", [](MessageBuilder& m) {
         auto l = m.initRoot<LF32>().initV(5);
         l.set(0, f32Bits(0x3fc00000)); l.set(1, f32Bits(0x7fa00001)); l.set(2, f32Bits(0xffc12345));
         l.set(3, f32Bits(0x80000000)); l.set(4, f32Bits(0x7f800000));
       }},
      {"LF64", [](MessageBuilder& m) {
         auto l = m.initRoot<LF64>().initV(3);
         l.set(0, 1.5); l.set(1, f64Bits(0x7ff4000000000001ull)); l.set(2, -0.0);
       }},
      {"LBool", [](MessageBuilder& m) {
         auto l = m.initRoot<LBool>().initV(9);
         bool v[9] = {1, 0, 1, 1, 0, 0, 0, 1, 1};
         for (int k = 0; k < 9; k++) l.set(k, v[k]);
       }},
      {"LVoid", [](MessageBuilder& m) { m.initRoot<LVoid>().initV(3); }},
      {"LText", [](MessageBuilder& m) {
         auto l = m.initRoot<LText>().initV(3);
         l.set(0, "ab"); l.set(1, ""); l.set(2, "\xc3\xbc");
       }},
      {"LData", [](MessageBuilder& m) {
         auto l = m.initRoot<LData>().initV(2);
         kj::byte a[3] = {1, 0, 0xff};
         l.set(0, Data::Reader(a, 3));
         l.set(1, Data::Reader());
       }},
      {"LListU8", [](MessageBuilder& m) {
         auto l = m.initRoot<LListU8>().initV(2);
         auto a = l.init(0, 2);
         a.set(0, 1); a.set(1, 2);
         l.init(1, 1).set(0, 3);
       }},
      {"LSU8", [](MessageBuilder& m) {
         auto l = m.initRoot<LSU8>().initV(2);
         l[0].setA(1); l[0].setB(9); l[1].setA(0xfe); l[1].setB(8);
       }},
      {"LSU16", [](MessageBuilder& m) {
         auto l = m.initRoot<LSU16>().initV(2);
         l[0].setA(0x1234); l[0].setB(9); l[1].setA(0xcdef); l[1].setB(8);
       }},
      {"LSU32", [](MessageBuilder& m) {
         auto l = m.initRoot<LSU32>().initV(2);
         l[0].setA(0x11223344); l[0].setB(5); l[0].setT("x0");
         l[1].setA(0xdeadbeef); l[1].setB(6); l[1].setT("x1");
       }},
      {"LSU64", [](MessageBuilder& m) {
         auto l = m.initRoot<LSU64>().initV(2);
         l[0].setA(0x0123456789abcdefull); l[0].setB(5); l[1].setA(7); l[1].setB(6);
       }},
      {"LSF32", [](MessageBuilder& m) {
         auto l = m.initRoot<LSF32>().initV(2);
         l[0].setA(f32Bits(0x7fa00001)); l[0].setB(1.0f); l[1].setA(-2.0f); l[1].setB(0.5f);
       }},
      {"LSBool", [](MessageBuilder& m) {
         auto l = m.initRoot<LSBool>().initV(2);
         l[0].setA(true); l[0].setB(false); l[1].setA(false); l[1].setB(true);
       }},
      {"LSText", [](MessageBuilder& m) {
         auto l = m.initRoot<LSText>().initV(2);
         l[0].setT("hi"); l[0].setN(1); l[1].setT("yo"); l[1].setN(2);
       }},
      {"LSPtrOnly", [](MessageBuilder& m) {
         auto l = m.initRoot<LSPtrOnly>().initV(2);
         l[0].setT("p0"); l[1].setT("p1");
       }},
      {"LSDataOnly", [](MessageBuilder& m) {
         auto l = m.initRoot<LSDataOnly>().initV(2);
         l[0].setA(0x0102030405060708ull); l[1].setA(0xa0b0c0d0e0f00010ull);
       }},
      {"LSWide", [](MessageBuilder& m) {
         auto l = m.initRoot<LSWide>().initV(2);
         l[0].setA(0x11112222); l[0].setT("w0"); l[0].setC(5); l[0].setU("u0");
         l[1].setA(0x33334444); l[1].setT("w1"); l[1].setC(6); l[1].setU("u1");
       }},
  };
}

static std::string escapedError(kj::Exception& e);

static void emit(const std::string& name, MessageBuilder& m, const Reader& read) {
  auto flat = messageToFlatArray(m);
  std::string out;
  try {
    out = read(flat);
  } catch (kj::Exception& e) {
    out = escapedError(e);
  }
  printf("%s|%s|%s\n", name.c_str(), hexOf(flat.asBytes()).c_str(), out.c_str());
}

typedef std::function<std::string(MessageBuilder&)> Write;

template <typename R, typename F>
static Write writeList(F f) {
  return [f](MessageBuilder& m) {
    auto l = m.getRoot<R>().getV();
    f(l);
    return "n=" + u(l.size());
  };
}

struct NamedWrite {
  const char* name;
  Write write;
};

static std::vector<NamedWrite> listWrites() {
  return {
      {"LU8", writeList<LU8>([](List<uint8_t>::Builder l) { l.set(0, 0x5a); })},
      {"LU16", writeList<LU16>([](List<uint16_t>::Builder l) { l.set(0, 0x5a5b); })},
      {"LU32", writeList<LU32>([](List<uint32_t>::Builder l) { l.set(0, 0x5a5b5c5d); })},
      {"LU64", writeList<LU64>([](List<uint64_t>::Builder l) { l.set(0, 0x5a5b5c5d5e5f6061ull); })},
      {"LF32", writeList<LF32>([](List<float>::Builder l) { l.set(0, 1.25f); })},
      {"LF64", writeList<LF64>([](List<double>::Builder l) { l.set(0, -3.5); })},
      {"LBool", writeList<LBool>([](List<bool>::Builder l) { l.set(0, false); })},
      {"LVoid", writeList<LVoid>([](List<Void>::Builder) {})},
      {"LText", writeList<LText>([](List<Text>::Builder l) { l.set(0, "zz"); })},
      {"LData", writeList<LData>([](List<Data>::Builder l) {
         kj::byte b[1] = {9};
         l.set(0, Data::Reader(b, 1));
       })},
      {"LListU8", writeList<LListU8>([](List<List<uint8_t>>::Builder l) { l.init(0, 1).set(0, 7); })},
      {"LSU8", writeList<LSU8>([](List<SU8>::Builder l) { l[0].setA(0x5a); })},
      {"LSU16", writeList<LSU16>([](List<SU16>::Builder l) { l[0].setA(0x5a5b); })},
      {"LSU32", writeList<LSU32>([](List<SU32>::Builder l) {
         l[0].setA(0x5a5b5c5d);
         l[0].setT("zz");
       })},
      {"LSU64", writeList<LSU64>([](List<SU64>::Builder l) { l[0].setA(0x5a5b5c5d5e5f6061ull); })},
      {"LSF32", writeList<LSF32>([](List<SF32>::Builder l) { l[0].setA(1.25f); })},
      {"LSBool", writeList<LSBool>([](List<SBool>::Builder l) { l[0].setB(false); })},
      {"LSText", writeList<LSText>([](List<SText>::Builder l) {
         l[0].setT("zz");
         l[0].setN(7);
       })},
      {"LSData", writeList<LSData>([](List<SData>::Builder l) {
         kj::byte b[1] = {9};
         l[0].setT(Data::Reader(b, 1));
       })},
      {"LSListU8", writeList<LSListU8>([](List<SListU8>::Builder l) { l[0].initT(1).set(0, 7); })},
      {"LSVoid", writeList<LSVoid>([](List<SVoid>::Builder l) { l[0].setN(7); })},
      {"LSPtrOnly", writeList<LSPtrOnly>([](List<SPtrOnly>::Builder l) { l[0].setT("zz"); })},
      {"LSDataOnly", writeList<LSDataOnly>([](List<SDataOnly>::Builder l) { l[0].setA(0x5a); })},
  };
}

static std::string escapedError(kj::Exception& e) {
  std::string out = "ERR ";
  for (char c : e.getDescription()) {
    char buf[5];
    if (c >= 0x20 && c < 0x7f && c != '\\' && c != '|') out += c;
    else {
      snprintf(buf, sizeof buf, "\\x%02x", (unsigned char)c);
      out += buf;
    }
  }
  return out;
}

static int builderRows() {
  auto writes = listWrites();
  for (auto& w : listWriters()) {
    for (auto& r : writes) {
      MallocMessageBuilder m;
      w.build(m);
      auto before = messageToFlatArray(m);
      std::string out;
      try {
        out = r.write(m);
      } catch (kj::Exception& e) {
        out = escapedError(e);
      }
      auto after = messageToFlatArray(m);
      FlatArrayMessageReader reader(after);
      auto canon = reader.getRoot<AnyStruct>().canonicalize();
      printf("%s>%s|%s|%s|%s\n", w.name, r.name, hexOf(before.asBytes()).c_str(), out.c_str(),
             hexOf(canon.asBytes()).c_str());
    }
  }
  return 0;
}

int main(int argc, char** argv) {
  if (argc > 1 && strcmp(argv[1], "builder") == 0) return builderRows();
  auto readers = listReaders();
  for (auto& w : listWriters()) {
    for (auto& r : readers) {
      MallocMessageBuilder m;
      w.build(m);
      emit(std::string(w.name) + ">" + r.name, m, r.read);
    }
  }

  auto readNew = [](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return newScalars(m.getRoot<NewScalars>());
  };
  auto readOld = [](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return "{a=" + u(m.getRoot<OldScalars>().getA()) + "}";
  };
  {
    MallocMessageBuilder m;
    m.initRoot<OldScalars>().setA(7);
    emit("OldScalars>NewScalars", m, readNew);
  }
  {
    MallocMessageBuilder m;
    m.initRoot<NewScalars>();
    emit("NewScalarsEmpty>NewScalars", m, readNew);
  }
  {
    MallocMessageBuilder m;
    auto s = m.initRoot<NewScalars>();
    s.setA(8); s.setE(100); s.setC(false); s.setD(f32Bits(0x7fa00001)); s.setB(1); s.setF(2.0);
    s.setT("set"); s.initP().setX(77);
    auto l = s.initL(1);
    l.set(0, 99);
    emit("NewScalars>NewScalars", m, readNew);
    emit("NewScalars>OldScalars", m, readOld);
  }
  {
    MallocMessageBuilder m;
    auto l = m.initRoot<LOldScalars>().initV(2);
    l[0].setA(1); l[1].setA(2);
    emit("LOldScalars>LNewScalars", m, [](kj::ArrayPtr<const word> w) {
      FlatArrayMessageReader m(w);
      return list(m.getRoot<LNewScalars>().getV(), newScalars);
    });
  }
  {
    MallocMessageBuilder m;
    auto l = m.initRoot<LNewScalars>().initV(2);
    l[0].setA(3); l[0].setT("q"); l[1].setA(4);
    emit("LNewScalars>LOldScalars", m, [](kj::ArrayPtr<const word> w) {
      FlatArrayMessageReader m(w);
      return list(m.getRoot<LOldScalars>().getV(),
                  [](OldScalars::Reader s) { return "{a=" + u(s.getA()) + "}"; });
    });
  }
  {
    MallocMessageBuilder m;
    m.initRoot<OldPtrs>().setT("x");
    emit("OldPtrs>NewPtrs", m, [](kj::ArrayPtr<const word> w) {
      FlatArrayMessageReader m(w);
      auto s = m.getRoot<NewPtrs>();
      return "{t=" + txt(s.getT()) + ",u=" + txt(s.getU()) + ",n=" + u(s.getN()) + "}";
    });
  }
  auto readText = [](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return txt(m.getRoot<TextAsData>().getV());
  };
  auto readData = [](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return dat(m.getRoot<DataAsText>().getV());
  };
  auto readBytes = [](kj::ArrayPtr<const word> w) {
    FlatArrayMessageReader m(w);
    return list(m.getRoot<BytesList>().getV(), [](uint8_t v) { return u(v); });
  };
  {
    MallocMessageBuilder m;
    kj::byte b[3] = {'h', 'i', 0};
    m.initRoot<DataAsText>().setV(Data::Reader(b, 3));
    emit("DataNul>Text", m, readText);
  }
  {
    MallocMessageBuilder m;
    kj::byte b[2] = {'h', 'i'};
    m.initRoot<DataAsText>().setV(Data::Reader(b, 2));
    emit("DataNoNul>Text", m, readText);
  }
  {
    MallocMessageBuilder m;
    m.initRoot<DataAsText>().setV(Data::Reader());
    emit("DataEmpty>Text", m, readText);
  }
  {
    MallocMessageBuilder m;
    m.initRoot<TextAsData>().setV("hi");
    emit("Text>Data", m, readData);
    emit("Text>ListU8", m, readBytes);
  }
  {
    MallocMessageBuilder m;
    auto l = m.initRoot<BytesList>().initV(2);
    l.set(0, 'o'); l.set(1, 0);
    emit("ListU8>Text", m, readText);
    emit("ListU8>Data", m, readData);
  }
  return 0;
}
