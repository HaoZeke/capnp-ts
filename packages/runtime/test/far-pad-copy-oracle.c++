// Recovering and strict copies of near, far and double-far pointers in Cap'n Proto C++ 1.6.1,
// the expectations of golden/far-pad-copy-161.txt, golden/far-cap-limit-copy-161.txt and
// golden/recovered-default-copy-161.txt.
//
// Build: c++ -std=c++20 -I<prefix>/include far-pad-copy-oracle.c++ -L<prefix>/lib \
//          -lcapnp-rpc -lcapnp -lkj-async -lkj -o far-pad-copy-oracle
// Run:   ./far-pad-copy-oracle golden/pointer-kinds.cgr.bin < cases > golden/far-pad-copy-161.txt
//
// Input lines are "SETUP <name> <framed message hex>" and
// "CASE <name> <op> <rec> <nesting limit> <traversal limit> <cap table>", tab separated; columns
// after these are ignored, so the golden file is also a valid input. <op> is "root" for
// MessageBuilder::setRoot of the Holder root, or the name of the Holder field that
// DynamicStruct::Builder::set copies. "D=S[i]" sets field D to element i of list field S,
// "D[i]=S[i]" inits list field D with the size of S and sets its element i with
// DynamicList::Builder::set, and "D=a" sets field D to the AnyPointer field a read with
// getAs as D's type, and "a=S" sets the AnyPointer field a to field S. <cap table> 1 gives the reader a cap table with one
// capability. Each CASE line is written back with OK and the copied message hex, or ERR and the
// error location, then the reports of the recovery callback as "<file>:<line> <description>".
#include <capnp/capability.h>
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/schema-loader.h>
#include <capnp/serialize.h>
#include <kj/exception.h>

#include <fstream>
#include <iostream>
#include <iterator>
#include <sstream>
#include <string>
#include <vector>

namespace {

std::string location(const kj::Exception& e) {
  std::string f(e.getFile());
  auto i = f.rfind("capnp/");
  if (i != std::string::npos) f = f.substr(i);
  return f + ":" + std::to_string(e.getLine());
}

struct Recorder final : public kj::ExceptionCallback {
  std::vector<std::string> reports;
  void onRecoverableException(kj::Exception&& e) override {
    std::string description(e.getDescription().cStr());
    for (char& c : description) if (c == '\t' || c == '\n') c = ' ';
    reports.push_back(location(e) + " " + description);
  }
};

std::vector<capnp::word> words(const std::string& hex) {
  std::vector<capnp::word> out(hex.size() / 16);
  auto* bytes = reinterpret_cast<unsigned char*>(out.data());
  for (size_t i = 0; i + 1 < hex.size(); i += 2) bytes[i / 2] = std::stoul(hex.substr(i, 2), nullptr, 16);
  return out;
}

std::string toHex(kj::ArrayPtr<const kj::byte> b) {
  static const char* digits = "0123456789abcdef";
  std::string s;
  for (auto c : b) {
    s += digits[c >> 4];
    s += digits[c & 15];
  }
  return s;
}

std::vector<std::string> split(const std::string& line) {
  std::vector<std::string> cols;
  std::istringstream is(line);
  std::string col;
  while (std::getline(is, col, '\t')) cols.push_back(col);
  return cols;
}

}  // namespace

int main(int argc, char** argv) {
  std::ifstream cgrFile(argv[1], std::ios::binary);
  std::string cgr((std::istreambuf_iterator<char>(cgrFile)), std::istreambuf_iterator<char>());
  kj::ArrayPtr<const capnp::word> cgrWords(reinterpret_cast<const capnp::word*>(cgr.data()), cgr.size() / 8);
  capnp::FlatArrayMessageReader cgrReader(cgrWords);
  capnp::SchemaLoader loader;
  capnp::StructSchema holder;
  for (auto node : cgrReader.getRoot<capnp::schema::CodeGeneratorRequest>().getNodes()) {
    auto schema = loader.load(node);
    if (kj::StringPtr(node.getDisplayName()).endsWith(":Holder")) holder = schema.asStruct();
  }

  std::vector<std::pair<std::string, std::vector<capnp::word>>> setups;
  std::string line;
  while (std::getline(std::cin, line)) {
    auto cols = split(line);
    if (cols.empty()) continue;
    if (cols[0] == "SETUP") {
      setups.emplace_back(cols[1], words(cols[2]));
      std::cout << "SETUP\t" << cols[1] << "\t" << cols[2] << "\n";
      continue;
    }
    const std::string& name = cols[1];
    const std::string& op = cols[2];
    bool rec = cols[3] == "1";
    capnp::ReaderOptions options;
    options.nestingLimit = std::stoi(cols[4]);
    options.traversalLimitInWords = std::stoull(cols[5]);
    bool capTable = cols[6] == "1";
    const std::vector<capnp::word>* message = nullptr;
    for (auto& s : setups) if (s.first == name) message = &s.second;

    auto copy = [&]() -> std::string {
      try {
        capnp::FlatArrayMessageReader reader(kj::arrayPtr(message->data(), message->size()), options);
        auto caps = kj::heapArrayBuilder<kj::Maybe<kj::Own<capnp::ClientHook>>>(1);
        caps.add(capnp::newBrokenCap("cap0"));
        capnp::ReaderCapabilityTable table(caps.finish());
        auto any = reader.getRoot<capnp::AnyPointer>();
        if (capTable) any = table.imbue(any);
        auto src = any.getAs<capnp::DynamicStruct>(holder);
        capnp::MallocMessageBuilder builder;
        auto eq = op.find('=');
        if (op == "root") {
          builder.setRoot(src);
        } else if (eq == std::string::npos) {
          builder.initRoot<capnp::DynamicStruct>(holder).set(op, src.get(op));
        } else {
          std::string dst = op.substr(0, eq), from = op.substr(eq + 1);
          auto dstRoot = builder.initRoot<capnp::DynamicStruct>(holder);
          auto br = dst.find('[');
          if (dst == "a") {
            dstRoot.set("a", src.get(from));
          } else if (from == "a") {
            auto field = holder.getFieldByName(dst);
            auto type = field.getType();
            auto any = src.get("a").as<capnp::AnyPointer>();
            if (type.isStruct()) dstRoot.set(dst, any.getAs<capnp::DynamicStruct>(type.asStruct()));
            else dstRoot.set(dst, any.getAs<capnp::DynamicList>(type.asList()));
          } else {
            auto sbr = from.find('[');
            auto list = src.get(from.substr(0, sbr)).as<capnp::DynamicList>();
            unsigned idx = std::stoul(from.substr(sbr + 1));
            if (br == std::string::npos) {
              dstRoot.set(dst, list[idx]);
            } else {
              auto out = dstRoot.init(dst.substr(0, br), list.size()).as<capnp::DynamicList>();
              out.set(idx, list[idx]);
            }
          }
        }
        return "OK\t" + toHex(capnp::messageToFlatArray(builder).asBytes());
      } catch (kj::Exception& e) {
        return "ERR\t" + location(e);
      }
    };
    std::cout << "CASE";
    for (int i = 1; i <= 6; i++) std::cout << "\t" << cols[i];
    if (rec) {
      Recorder recorder;
      std::cout << "\t" << copy();
      for (auto& r : recorder.reports) std::cout << "\t" << r;
    } else {
      std::cout << "\t" << copy();
    }
    std::cout << "\n";
  }
  return 0;
}
