// Cap'n Proto C++ reference for scripts/diff-fuzz/run.mjs.
//
// Usage: diff-fuzz-oracle <packed|canon> < cases > results
// Each input line is tab separated: key, input bytes as hex, then op fields.
// Each output line is: key[#sub] TAB result TAB note. The note is the
// exception text and is not compared.
//
// packed: one PackedMessageReader over a kj::ArrayInputStream with default
//   ReaderOptions. Result "ok n=<segments> <words>:<fnv> ..." and, as #end,
//   the number of input bytes the reader consumed.
// canon: FlatArrayMessageReader with traversalLimitInWords from the third
//   field (0 for the default). #canon is "ok <words>:<fnv>" of the canonical
//   words, #iscanon is MessageReader::isCanonical on a second reader.
// Both ops also print #valid, which only selects the inputs of the CLI cases.

#include <capnp/any.h>
#include <capnp/message.h>
#include <capnp/serialize-packed.h>
#include <capnp/serialize.h>
#include <kj/debug.h>
#include <kj/exception.h>
#include <kj/io.h>

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

using capnp::word;
typedef unsigned char byte;

static std::vector<std::string> split(const std::string& s, char sep) {
  std::vector<std::string> out;
  size_t start = 0;
  for (;;) {
    size_t p = s.find(sep, start);
    if (p == std::string::npos) {
      out.push_back(s.substr(start));
      return out;
    }
    out.push_back(s.substr(start, p - start));
    start = p + 1;
  }
}

static int hexval(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  throw std::runtime_error("bad hex");
}

static std::vector<byte> unhex(const std::string& h) {
  if (h.size() % 2) throw std::runtime_error("odd hex");
  std::vector<byte> out(h.size() / 2);
  for (size_t i = 0; i < out.size(); i++) out[i] = hexval(h[2 * i]) * 16 + hexval(h[2 * i + 1]);
  return out;
}

// FNV-1a 32 bit; run.mjs computes the same.
static uint32_t fnv(const byte* p, size_t n) {
  uint32_t h = 0x811c9dc5u;
  for (size_t i = 0; i < n; i++) {
    h ^= p[i];
    h *= 0x01000193u;
  }
  return h;
}

static std::string sized(const word* p, size_t words) {
  // A zero length segment may have a null begin().
  uint32_t h = words == 0 ? fnv(nullptr, 0) : fnv(reinterpret_cast<const byte*>(p), words * 8);
  char buf[32];
  snprintf(buf, sizeof(buf), "%zu:%08x", words, h);
  return buf;
}

static std::string clean(std::string s) {
  for (auto& c : s)
    if (c == '\t' || c == '\n' || c == '\r') c = ' ';
  if (s.size() > 300) s = s.substr(0, 300);
  return s;
}

static void emit(const std::string& key, const std::string& result, const std::string& note = "") {
  std::cout << key << '\t' << result << '\t' << note << '\n';
}

// "yes" when the root is a struct and canonicalize reads the whole message
// within the default limits. run.mjs feeds only such messages to the CLI.
static std::string valid(capnp::MessageReader& reader) {
  try {
    auto root = reader.getRoot<capnp::AnyPointer>();
    if (root.getPointerType() != capnp::PointerType::STRUCT) return "no";
    root.getAs<capnp::AnyStruct>().canonicalize();
    return "yes";
  } catch (const kj::Exception& e) {
    return "no";
  }
}

static void opPacked(const std::vector<std::string>& f) {
  auto bytes = unhex(f[1]);
  kj::ArrayPtr<const byte> arr(bytes.data(), bytes.size());
  try {
    kj::ArrayInputStream in(arr);
    std::ostringstream os;
    std::string isValid;
    {
      capnp::PackedMessageReader reader(in);
      // The reader accepted the segment table, so an independent unpack of
      // the first word gives the segment count.
      kj::ArrayInputStream in2(arr);
      capnp::_::PackedInputStream p2(in2);
      uint32_t first[2];
      p2.read(first, 8);
      uint32_t count = first[0] + 1;
      os << "ok n=" << count;
      for (uint32_t i = 0; i < count; i++) {
        auto seg = reader.getSegment(i);
        os << ' ' << sized(seg.begin(), seg.size());
      }
      isValid = valid(reader);
    }
    emit(f[0], os.str());
    emit(f[0] + "#end", std::to_string(arr.size() - in.tryGetReadBuffer().size()));
    emit(f[0] + "#valid", isValid);
  } catch (const kj::Exception& e) {
    emit(f[0], "err", clean(e.getDescription().cStr()));
  }
}

static void opCanon(const std::vector<std::string>& f) {
  auto bytes = unhex(f[1]);
  if (bytes.size() % 8) throw std::runtime_error("input is not whole words");
  auto words = kj::heapArray<word>(bytes.size() / 8);
  if (bytes.size()) memcpy(words.begin(), bytes.data(), bytes.size());
  capnp::ReaderOptions opts;
  uint64_t limit = std::stoull(f[2]);
  if (limit != 0) opts.traversalLimitInWords = limit;
  try {
    capnp::FlatArrayMessageReader reader(words, opts);
    auto canon = reader.getRoot<capnp::AnyStruct>().canonicalize();
    emit(f[0] + "#canon", "ok " + sized(canon.begin(), canon.size()));
  } catch (const kj::Exception& e) {
    emit(f[0] + "#canon", "err", clean(e.getDescription().cStr()));
  }
  try {
    capnp::FlatArrayMessageReader reader(words, opts);
    emit(f[0] + "#iscanon", reader.isCanonical() ? "true" : "false");
  } catch (const kj::Exception& e) {
    emit(f[0] + "#iscanon", "err", clean(e.getDescription().cStr()));
  }
  try {
    capnp::FlatArrayMessageReader reader(words);
    emit(f[0] + "#valid", valid(reader));
  } catch (const kj::Exception& e) {
    emit(f[0] + "#valid", "no");
  }
}

int main(int argc, char** argv) {
  if (argc != 2) {
    std::cerr << "usage: diff-fuzz-oracle <packed|canon> < cases\n";
    return 2;
  }
  std::string op = argv[1];
  void (*fn)(const std::vector<std::string>&);
  if (op == "packed") {
    fn = opPacked;
  } else if (op == "canon") {
    fn = opCanon;
  } else {
    std::cerr << "unknown op " << op << "\n";
    return 2;
  }
  std::ios::sync_with_stdio(false);
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    auto fields = split(line, '\t');
    try {
      fn(fields);
    } catch (const std::exception& e) {
      emit(fields[0], "harness-error", e.what());
    }
  }
  return 0;
}
