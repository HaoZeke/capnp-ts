// Recorder for any-pointer-default.test.ts: hand-made struct nodes with a
// default of the AnyPointer kind, which `capnp compile` refuses to write.
// On an AnyPointer field the loader accepts it, and DynamicStruct::Reader::get
// and DynamicStruct::Builder::get read the field of an empty struct and ignore
// it. On a field of another pointer type the loader rejects the node.
// Build against Cap'n Proto 1.6.1:
//   g++ -std=c++20 any-pointer-default-oracle.c++ \
//     -lcapnp-rpc -lcapnp -lkj-async -lkj -o any-pointer-default-oracle
//   ./any-pointer-default-oracle > golden/any-pointer-default-161.txt
// Each line is NODE<TAB>name<TAB>the node as a flat message in hex, followed
// by LOAD<TAB>name<TAB>ok or the error description, then for a loaded node
// RESULT<TAB>reader or builder<TAB>value.
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/schema-loader.h>
#include <capnp/schema.capnp.h>
#include <capnp/serialize.h>
#include <kj/encoding.h>
#include <iostream>
#include <string>

using capnp::schema::Node;

static const uint64_t ID = 0xd1a5e0f2b3c40001ull;
static const char* TYPES[] = {"AnyPointer", "Text", "Data", "Struct", "List(UInt8)"};

static std::string summary(capnp::DynamicValue::Reader v) {
  switch (v.getType()) {
    case capnp::DynamicValue::ANY_POINTER:
      return v.as<capnp::AnyPointer>().isNull() ? "null" : "set";
    default:
      return "other";
  }
}

int main() {
  for (uint16_t kind = 0; kind < 5; kind++) {
    capnp::MallocMessageBuilder nodeMsg;
    auto node = nodeMsg.initRoot<Node>();
    node.setId(ID);
    node.setDisplayName("apd.capnp:Apd");
    node.setDisplayNamePrefixLength(10);
    auto st = node.initStruct();
    st.setPointerCount(1);
    st.setPreferredListEncoding(capnp::schema::ElementSize::POINTER);
    auto f = st.initFields(1)[0];
    f.setName("f");
    f.setDiscriminantValue(capnp::schema::Field::NO_DISCRIMINANT);
    auto slot = f.initSlot();
    slot.setHadExplicitDefault(true);
    auto type = slot.initType();
    switch (kind) {
      case 0: type.initAnyPointer().initUnconstrained().setAnyKind(); break;
      case 1: type.setText(); break;
      case 2: type.setData(); break;
      case 3: type.initStruct().setTypeId(ID); break;
      case 4: type.initList().initElementType().setUint8(); break;
    }
    auto dflt = slot.initDefaultValue().initAnyPointer().initAsAnyStruct(1, 0);
    dflt.getDataSection()[0] = 7;
    const char* name = TYPES[kind];
    auto flat = capnp::messageToFlatArray(nodeMsg);
    std::cout << "NODE\t" << name << "\t" << kj::encodeHex(flat.asBytes()).cStr() << "\n";

    capnp::SchemaLoader loader;
    kj::Maybe<capnp::StructSchema> schema;
    KJ_IF_MAYBE(e, kj::runCatchingExceptions([&]() { schema = loader.load(node.asReader()).asStruct(); })) {
      std::cout << "LOAD\t" << name << "\t" << e->getDescription().cStr() << "\n";
    }
    KJ_IF_MAYBE(s, schema) {
      std::cout << "LOAD\t" << name << "\tok\n";
      capnp::MallocMessageBuilder msg;
      auto builder = msg.initRoot<capnp::DynamicStruct>(*s);
      std::cout << "RESULT\treader\t" << summary(builder.asReader().get("f")) << "\n";
      std::cout << "RESULT\tbuilder\t" << summary(builder.get("f").asReader()) << "\n";
    }
  }
}
