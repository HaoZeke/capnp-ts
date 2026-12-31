// Prints golden/json-value-161.txt: JsonCodec encode and decode of json.capnp `Value` fields
// with handleByAnnotation, as `capnp convert` runs it, against Cap'n Proto C++ 1.6.1.
//
//   g++ -std=c++17 -O1 json-value-oracle.c++ -I/opt/capnp/1.6.1/include \
//     -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib \
//     -lcapnp-json -lcapnpc -lcapnp -lkj -pthread -o json-value-oracle
//   ./json-value-oracle json-value.capnp /opt/capnp/1.6.1/include > golden/json-value-161.txt
//
// Each row is `op <TAB> type <TAB> pretty <TAB> input hex <TAB> result`. The result is
// `ok <hex>` or `error <description>`.
//   enc, encbin   input is a stream-framed message of `type`; result is the JSON bytes.
//   encplain      as enc, without handleByAnnotation.
//   encfield      input is a Holder message; `type` names a field whose value is encoded alone.
//   dec           input is JSON; result is the canonical bytes of the decoded root.
//   decplain      as dec, without handleByAnnotation.
//   decfield      input is JSON decoded as the type of Holder field `type`, adopted into an
//                 empty Holder; result is the canonical bytes of the Holder.
//   rt            input is a Holder message, encoded and then decoded by a new codec; result
//                 is the canonical bytes of the decoded Holder.
// enc and rt rows are given as capnp text and written as the message TextCodec builds from it.
#include <capnp/compat/json.h>
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/schema-parser.h>
#include <capnp/serialize-text.h>
#include <capnp/serialize.h>
#include <kj/debug.h>
#include <kj/encoding.h>
#include <stdio.h>
#include <string>
#include <vector>

namespace {

struct Case {
  const char* op;
  const char* type;
  bool pretty;
  std::string input;
};

std::string hexOf(kj::ArrayPtr<const kj::byte> bytes) {
  return std::string(kj::encodeHex(bytes).cStr());
}

std::vector<kj::byte> fromHex(const std::string& hex) {
  std::vector<kj::byte> out(hex.size() / 2);
  for (size_t i = 0; i < out.size(); i++) out[i] = std::stoi(hex.substr(i * 2, 2), nullptr, 16);
  return out;
}

std::string nested(int depth, const char* leaf) {
  std::string s;
  for (int i = 0; i < depth; i++) s += "[";
  s += leaf;
  for (int i = 0; i < depth; i++) s += "]";
  return s;
}

std::vector<Case> cases() {
  std::vector<Case> c;
  auto enc = [&](const char* type, const std::string& text) {
    c.push_back({"enc", type, false, text});
    c.push_back({"enc", type, true, text});
  };
  auto dec = [&](const char* type, const std::string& json) {
    c.push_back({"dec", type, false, json});
  };

  // One row per Value union member.
  enc("Holder", "(value = (null = void))");
  enc("Holder", "(value = (boolean = true))");
  enc("Holder", "(value = (boolean = false))");
  enc("Holder", "(value = (number = 123))");
  enc("Holder", "(value = (string = \"hello\"))");
  enc("Holder", "(value = (array = [(number = 123), (string = \"hello\"), "
                "(object = [(name = \"object\", value = (boolean = true))])]))");
  enc("Holder", "(value = (object = [(name = \"a\", value = (number = 1)), "
                "(name = \"b\", value = (array = []))]))");
  enc("Holder", "(value = (call = (function = \"BinData\", params = [(number = 0), "
                "(string = \"Zm9vCg==\")])))");
  enc("Holder", "(value = (call = (function = \"f\", params = [])))");
  enc("Holder", "(value = (call = (function = \"a\\\"b\", params = [(null = void)])))");
  enc("Holder", "(value = (raw = \"{\\\"pre\\\": [1, 2]}\"))");
  enc("Holder", "(value = (raw = \"\"))");
  enc("Holder", "(values = [(raw = \"1\\n2\"), (raw = \"3\")])");
  enc("Holder", "(values = [(null = void), (boolean = true), (number = -2.5), (string = \"s\"), "
                "(array = [(number = 1)]), (object = []), (call = (function = \"g\")), "
                "(raw = \"7\")])");
  enc("Holder", "(nested = [[(number = 1)], [], [(string = \"x\"), (null = void)]])");
  enc("Holder", "(value = (object = []))");
  enc("Holder", "(value = (array = []))");
  enc("Holder", "(value = ())");
  enc("Holder", "(value = (string = \"\"))");
  enc("Holder", "(value = (object = [(name = \"\", value = ())]))");

  // Numbers as kj prints a double, including NaN and the infinities.
  for (const char* n : {"0.1", "-0", "0", "1e21", "1e-7", "5e-324", "1.7976931348623157e308",
                        "123456789012345678", "nan", "inf", "-inf", "100", "1e100", "0.3",
                        "2.5e-5", "123456.789", "4294967296"}) {
    enc("Holder", std::string("(value = (number = ") + n + "))");
  }

  // Strings and names: escapes, non-ASCII, invalid UTF-8.
  enc("Holder", "(value = (string = \"q\\\"b\\\\s\\n\\t\\r\\x01\\x1f\\x7f/\"))");
  enc("Holder", "(value = (string = \"\\xc3\\xa9 \\xf0\\x9f\\x98\\x80\"))");
  enc("Holder", "(value = (string = \"\\xff\\xfe\"))");
  enc("Holder", "(value = (object = [(name = \"n\\\"\\xff\", value = (string = \"\\xed\\xa0\\x80\"))]))");
  enc("Holder", "(value = (call = (function = \"\\xff\", params = [(string = \"\\xff\")])))");

  // Pretty printing: long elements, nesting, a call with long parameters.
  enc("Holder", "(value = (array = [(string = \"this is a long string in order to force "
                "multi-line pretty printing\"), (number = 1)]))");
  enc("Holder", "(value = (object = [(name = \"k\", value = (array = [(string = \"this is a long "
                "string in order to force multi-line pretty printing\"), (number = 2)])), "
                "(name = \"j\", value = (null = void))]))");
  enc("Holder", "(value = (call = (function = \"F\", params = [(string = \"this is a long string "
                "in order to force multi-line pretty printing\"), (number = 3)])))");
  enc("Holder", "(values = [(raw = \"this raw value is long enough to make the list split over lines\"), "
                "(raw = \"0\")])");

  // Value in unions, groups, a renamed field, a flattened union, a nested struct.
  enc("Holder", "(choice = (json = (array = [(number = 1)])))");
  enc("Holder", "(choice = (json = ()))");
  enc("Holder", "(choice = (text = \"t\"))");
  enc("Holder", "(grp = (inner = (object = [(name = \"x\", value = (number = 1))]), n = 5))");
  enc("Holder", "(renamed = (string = \"r\"))");
  enc("Holder", "(flat = (fa = (array = [(boolean = false)])))");
  enc("Holder", "(flat = (fb = 4))");
  enc("Holder", "(wrapped = (v = (number = 9)), after = \"end\")");
  enc("Holder", "(value = (number = 1), values = [(number = 2)], nested = [[(number = 3)]], "
                "choice = (json = (number = 4)), grp = (inner = (number = 5)), "
                "renamed = (number = 6), flat = (fa = (number = 7)), wrapped = (v = (number = 8)), "
                "after = \"z\")");

  // A Value root.
  enc("Value", "(array = [(number = 123), (string = \"hello\"), "
               "(object = [(name = \"object\", value = (boolean = true))])])");
  enc("Value", "()");
  enc("Value", "(call = (function = \"f\", params = [(number = 1), (number = 2)]))");
  enc("Value", "(raw = \"[raw]\")");

  // Annotations on a Value field.
  enc("FlattenValue", "(f = (number = 1), t = \"x\")");
  enc("FlattenValue", "(f = (array = [(number = 1)]))");
  enc("FlattenThenPlain", "(a = (number = 1), b = (number = 2))");
  enc("PlainThenFlatten", "(a = (number = 1), b = (number = 2))");
  enc("Base64Value", "(v = (number = 1))");
  enc("HexValue", "(v = (number = 1))");
  enc("DiscValue", "(u = (a = (array = [(number = 1)])))");
  enc("DiscValue", "(u = (b = void))");
  enc("Wrapper", "(v = (string = \"w\"))");

  // Without handleByAnnotation a Value is a plain struct.
  c.push_back({"encplain", "Holder", false, "(value = (array = [(number = 1), (string = \"s\")]))"});
  c.push_back({"encplain", "Holder", true, "(value = (call = (function = \"f\", params = [])))"});

  // A Value or List(Value) encoded on its own.
  c.push_back({"encfield", "values", false, "(values = [(number = 1), (raw = \"r\"), (string = \"s\")])"});
  c.push_back({"encfield", "values", true, "(values = [(number = 1), (raw = \"r\"), (string = \"s\")])"});
  c.push_back({"encfield", "value", false, "(value = (object = [(name = \"k\", value = (null = void))]))"});
  c.push_back({"encfield", "nested", false, "(nested = [[(number = 1)], []])"});

  // Damaged Value messages, given as stream-framed hex.
  // Discriminant 8 is past the last member.
  c.push_back({"encbin", "Value", false,
               "000000000400000000000000020001000800000000000000"
               "00000000000000000000000000000000"});
  // `string` member whose pointer is a struct.
  c.push_back({"encbin", "Value", false,
               "000000000400000000000000020001000300000000000000"
               "0000000000000000fcffffff00000000"});
  // `array` member whose pointer is a List(UInt8) of 3.
  c.push_back({"encbin", "Value", false,
               "000000000500000000000000020001000400000000000000"
               "0000000000000000010000001a0000000102030000000000"});
  // `number` member holding -0, a negative NaN and a NaN with a payload.
  for (const char* bits : {"0000000000000080", "000000000000f8ff", "010000000000f07f"}) {
    c.push_back({"encbin", "Value", false,
                 std::string("00000000040000000000000002000100020000000000000") + "0" + bits +
                     "0000000000000000"});
  }
  // A null root.
  c.push_back({"encbin", "Value", false, "00000000010000000000000000000000"});
  // A Wrapper whose `v` pointer is a List(UInt8) of 3.
  c.push_back({"encbin", "Wrapper", false,
               "00000000030000000000000000000100010000001a0000000102030000000000"});

  // Decoding raw JSON into Value fields.
  dec("Holder", "{\"value\": [123, \"hello\", {\"object\": true}]}");
  for (const char* v : {"null", "true", "false", "0", "-0", "1.5", "1e400", "-1e400", "1e-400",
                        "123456789012345678901", "1E5", "1.", "-12.5e-3", "\"str\"", "\"\"",
                        "\"esc\\u00e9\\ud83d\\ude00\\u0000\\n\\/\"", "\"\\ud800\"",
                        "\"\xc3\xa9\"", "\"\xff\xfe\"", "[]", "{}", "[[], {}, [null]]",
                        "{\"a\": 1, \"a\": 2}", "{\"\": {\"\\u00ff\": [\"x\"]}}"}) {
    dec("Holder", std::string("{\"value\": ") + v + "}");
  }
  dec("Holder", "{\"values\": [1, \"a\", null, [], {}, true]}");
  dec("Holder", "{\"values\": []}");
  dec("Holder", "{\"nested\": [[1], [2, 3], []]}");
  dec("Holder", "{\"json\": {\"k\": [1]}}");
  dec("Holder", "{\"grp\": {\"inner\": \"g\", \"n\": 2}}");
  dec("Holder", "{\"renamed-value\": [false]}");
  dec("Holder", "{\"kind\": \"fa\", \"payload\": {\"x\": null}}");
  dec("Holder", "{\"payload\": [1], \"kind\": \"fa\"}");
  dec("Holder", "{\"kind\": \"fb\", \"payload\": 3}");
  dec("Holder", "{\"wrapped\": {\"v\": 9}, \"after\": \"end\"}");
  dec("Holder", "{\"value\": {\"array\": [{\"number\": 1}]}}");
  dec("Holder", "{\"value\": f(1)}");
  dec("Holder", std::string("{\"value\": ") + nested(62, "1") + "}");
  dec("Holder", std::string("{\"value\": ") + nested(63, "1") + "}");
  dec("Holder", std::string("{\"value\": ") + nested(64, "1") + "}");
  dec("Value", "[1, 2]");
  dec("Value", "\"x\"");
  dec("Value", "null");
  dec("Value", "{\"a\": {\"b\": [true]}}");
  dec("Value", nested(64, "0"));
  dec("FlattenValue", "{\"number\": 1, \"t\": \"x\"}");
  dec("FlattenThenPlain", "{\"number\": 1, \"b\": [2]}");
  dec("PlainThenFlatten", "{\"b\": [2]}");
  dec("Base64Value", "{\"v\": 1}");
  dec("HexValue", "{\"v\": 1}");
  dec("DiscValue", "{\"u\": {\"t\": \"a\", \"a\": [1]}}");
  dec("DiscValue", "{\"u\": {\"a\": {\"z\": 0}}}");
  dec("Wrapper", "{\"v\": [\"w\"]}");
  c.push_back({"decplain", "Holder", false, "{\"value\": {\"array\": [{\"number\": 1}]}}"});
  c.push_back({"decplain", "Holder", false, "{\"value\": [1]}"});
  c.push_back({"decfield", "values", false, "[1, \"a\", {\"b\": null}]"});
  c.push_back({"decfield", "value", false, "{\"k\": [1, 2]}"});
  c.push_back({"decfield", "nested", false, "[[1], []]"});

  // Round trip: encode, then decode the JSON with a new codec.
  for (const char* v : {"(null = void)", "(boolean = true)", "(number = -2.5)",
                        "(string = \"s\\xff\")", "(array = [(number = 1), (array = [])])",
                        "(object = [(name = \"k\", value = (object = []))])",
                        "(call = (function = \"f\", params = [(number = 1)]))",
                        "(raw = \"[1, {\\\"a\\\": null}]\")", "(raw = \"x\")",
                        "(number = nan)", "(number = inf)", "(number = -inf)"}) {
    for (bool pretty : {false, true}) {
      c.push_back({"rt", "Holder", pretty,
                   std::string("(value = ") + v + ", values = [" + v + "], choice = (json = " +
                       v + "), flat = (fa = " + v + "))"});
    }
  }
  return c;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 3) return 2;
  capnp::SchemaParser parser;
  kj::StringPtr importPath[] = {argv[2]};
  auto file = parser.parseDiskFile("json-value.capnp", argv[1], importPath);
  auto holder = file.getNested("Holder").asStruct();
  auto valueSchema = holder.getFieldByName("value").getType().asStruct();
  auto typeNamed = [&](kj::StringPtr name) -> capnp::StructSchema {
    if (name == "Value") return valueSchema;
    return file.getNested(name).asStruct();
  };

  for (auto& tc : cases()) {
    std::string op = tc.op;
    std::string inputHex;
    std::string result;
    KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() {
      bool isEnc = op == "enc" || op == "encplain" || op == "encfield" || op == "encbin" ||
                   op == "rt";
      if (isEnc) {
        auto rootType = op == "encfield" ? holder : typeNamed(tc.type);
        kj::Array<capnp::word> flat;
        if (op == "encbin") {
          auto bytes = fromHex(tc.input);
          flat = kj::heapArray<capnp::word>(bytes.size() / 8);
          memcpy(flat.begin(), bytes.data(), bytes.size());
        } else {
          capnp::MallocMessageBuilder b;
          capnp::TextCodec text;
          text.decode(tc.input.c_str(), b.initRoot<capnp::DynamicStruct>(rootType));
          flat = capnp::messageToFlatArray(b);
        }
        inputHex = hexOf(flat.asBytes());
        capnp::FlatArrayMessageReader reader(flat);
        auto root = reader.getRoot<capnp::DynamicStruct>(rootType);
        capnp::JsonCodec codec;
        codec.setPrettyPrint(tc.pretty);
        if (op != "encplain") codec.handleByAnnotation(rootType);
        kj::String json;
        if (op == "encfield") {
          auto field = holder.getFieldByName(tc.type);
          json = codec.encode(root.get(field), field.getType());
        } else {
          json = codec.encode(root);
        }
        if (op == "rt") {
          capnp::MallocMessageBuilder b;
          capnp::JsonCodec decoder;
          decoder.handleByAnnotation(rootType);
          auto out = b.initRoot<capnp::DynamicStruct>(rootType);
          decoder.decode(json, out);
          json = kj::str(kj::encodeHex(out.asReader().as<capnp::AnyStruct>().canonicalize().asBytes()));
        }
        result = "ok " + (op == "rt" ? std::string(json.cStr()) : hexOf(json.asBytes()));
      } else {
        inputHex = hexOf(kj::StringPtr(tc.input.c_str()).asBytes());
        capnp::MallocMessageBuilder b;
        capnp::JsonCodec codec;
        auto input = kj::ArrayPtr<const char>(tc.input.data(), tc.input.size());
        if (op == "decfield") {
          codec.handleByAnnotation(holder);
          auto root = b.initRoot<capnp::DynamicStruct>(holder);
          auto field = holder.getFieldByName(tc.type);
          root.adopt(field, codec.decode(input, field.getType(), b.getOrphanage()));
          auto words = root.asReader().as<capnp::AnyStruct>().canonicalize();
          result = "ok " + hexOf(words.asBytes());
        } else {
          auto rootType = typeNamed(tc.type);
          if (op != "decplain") codec.handleByAnnotation(rootType);
          auto root = b.initRoot<capnp::DynamicStruct>(rootType);
          codec.decode(input, root);
          auto words = root.asReader().as<capnp::AnyStruct>().canonicalize();
          result = "ok " + hexOf(words.asBytes());
        }
      }
    })) {
      result = std::string("error ") + e->getDescription().cStr();
    }
    for (auto& ch : result) {
      if (ch == '\n' || ch == '\t') ch = ' ';
    }
    printf("%s\t%s\t%d\t%s\t%s\n", tc.op, tc.type, tc.pretty ? 1 : 0, inputHex.c_str(),
           result.c_str());
  }
  return 0;
}
