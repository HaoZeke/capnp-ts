// Recorder for schema-loader-load.test.ts: SchemaLoader::load of the nodes of
// code generator requests. Each input line is a key, then requests as flat
// messages in hex; the nodes of each request are loaded in order into one
// loader. Each output line is the key, then per request "ok n=N" or "err@I"
// (I nodes loaded before the error), then the loaded set (id:which[:dw/pc])
// after the last request, then the first error description.
// Build against Cap'n Proto 1.6.1:
//   g++ -std=c++20 schema-loader-load-oracle.c++ -lcapnp -lkj -o schema-loader-load-oracle
//   ./schema-loader-load-oracle < golden/schema-loader-load-cases.tsv > golden/schema-loader-load-161.tsv
#include <capnp/message.h>
#include <capnp/schema-loader.h>
#include <capnp/schema.capnp.h>
#include <capnp/serialize.h>
#include <kj/debug.h>
#include <algorithm>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

using namespace capnp;

static std::vector<std::string> split(const std::string& s, char sep) {
  std::vector<std::string> out;
  size_t start = 0;
  for (;;) {
    size_t p = s.find(sep, start);
    if (p == std::string::npos) { out.push_back(s.substr(start)); return out; }
    out.push_back(s.substr(start, p - start));
    start = p + 1;
  }
}

static kj::Array<word> unhex(const std::string& h) {
  auto w = kj::heapArray<word>((h.size() / 2 + 7) / 8);
  memset(w.begin(), 0, w.size() * 8);
  auto b = w.asBytes();
  auto v = [](char c) { return c <= '9' ? c - '0' : c - 'a' + 10; };
  for (size_t i = 0; i + 1 < h.size(); i += 2) b[i / 2] = v(h[i]) * 16 + v(h[i + 1]);
  return w;
}

int main() {
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    auto f = split(line, '\t');
    SchemaLoader loader;
    std::string out = f[0];
    std::string note;
    std::vector<kj::Array<word>> keep;
    for (size_t bi = 1; bi < f.size(); bi++) {
      keep.push_back(unhex(f[bi]));
      size_t n = 0;
      try {
        FlatArrayMessageReader reader(keep.back());
        auto req = reader.getRoot<schema::CodeGeneratorRequest>();
        for (auto node : req.getNodes()) {
          loader.load(node);
          n++;
        }
        out += "\tok n=" + std::to_string(n);
      } catch (const kj::Exception& e) {
        out += "\terr@" + std::to_string(n);
        if (note.empty()) note = e.getDescription().cStr();
      }
    }
    std::vector<std::string> ids;
    for (auto s : loader.getAllLoaded()) {
      auto p = s.getProto();
      std::ostringstream o;
      o << std::hex << p.getId() << std::dec << ":" << (uint)p.which();
      if (p.isStruct()) o << ":" << p.getStruct().getDataWordCount() << "/" << p.getStruct().getPointerCount();
      ids.push_back(o.str());
    }
    std::sort(ids.begin(), ids.end());
    std::string set;
    for (auto& s : ids) set += (set.empty() ? "" : ",") + s;
    for (auto& c : note) if (c == '\t' || c == '\n') c = ' ';
    std::cout << out << "\t{" << set << "}\t" << note.substr(0, 200) << "\n";
  }
}
