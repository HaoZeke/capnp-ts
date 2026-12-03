#include "list-upgrade.capnp.h"
#include <capnp/dynamic.h>
#include <capnp/message.h>
#include <capnp/schema-parser.h>
#include <capnp/serialize.h>
#include <kj/exception.h>
#include <kj/filesystem.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>

using namespace capnp;

static void fillBlob(int len, Data::Builder blob) {
  memset(blob.begin(), 0xab, len);
}

static AllocationStrategy strategyOf(const char* s) {
  return std::string(s) == "fixed" ? AllocationStrategy::FIXED_SIZE
                                   : AllocationStrategy::GROW_HEURISTICALLY;
}

int main(int argc, char** argv) {
  if (argc < 6) return 2;
  std::string scenario = argv[1];
  uint first = static_cast<uint>(atoi(argv[2]));
  auto strategy = strategyOf(argv[3]);
  int blobLen = atoi(argv[4]);
  int count = atoi(argv[5]);
  MallocMessageBuilder mb(first, strategy);
  try {
    if (scenario == "wide") {
      auto root = mb.initRoot<SmallHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items[i].setA(0x1111111111110000ull + i);
      (void)mb.getRoot<WideHolder>().getItems().size();
    } else if (scenario == "addptr") {
      auto root = mb.initRoot<SmallHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items[i].setA(0x2222222222220000ull + i);
      (void)mb.getRoot<WithPtrHolder>().getItems().size();
    } else if (scenario == "moreptr") {
      auto root = mb.initRoot<WithPtrHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) {
        items[i].setA(0x3333333333330000ull + i);
        items[i].setName("nm" + std::to_string(i));
      }
      (void)mb.getRoot<MorePtrHolder>().getItems().size();
    } else if (scenario == "ptronly") {
      auto root = mb.initRoot<PtrOnlyHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items[i].setName("px" + std::to_string(i));
      (void)mb.getRoot<PtrMoreHolder>().getItems().size();
    } else if (scenario == "u8") {
      auto root = mb.initRoot<U8Holder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, 0x10 + i);
      (void)mb.getRoot<ByteStructHolder>().getItems().size();
    } else if (scenario == "u16") {
      auto root = mb.initRoot<U16Holder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, 0x1000 + i);
      (void)mb.getRoot<U16StructHolder>().getItems().size();
    } else if (scenario == "u32") {
      auto root = mb.initRoot<U32Holder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, 0xabc00000u + i);
      (void)mb.getRoot<U32StructHolder>().getItems().size();
    } else if (scenario == "u64") {
      auto root = mb.initRoot<U64Holder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, 0x4444444444440000ull + i);
      (void)mb.getRoot<U64StructHolder>().getItems().size();
    } else if (scenario == "text") {
      auto root = mb.initRoot<TextHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, "tx" + std::to_string(i));
      (void)mb.getRoot<TextStructHolder>().getItems().size();
    } else if (scenario == "void") {
      auto root = mb.initRoot<VoidHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      root.initItems(count);
      (void)mb.getRoot<VoidStructHolder>().getItems().size();
    } else if (scenario == "bit") {
      auto root = mb.initRoot<BitHolder>();
      if (blobLen > 0) fillBlob(blobLen, root.initBlob(blobLen));
      auto items = root.initItems(count);
      for (int i = 0; i < count; i++) items.set(i, i % 2 == 0);
      (void)mb.getRoot<BitStructHolder>().getItems().size();
    } else if (scenario == "nest") {
      auto root = mb.initRoot<NestSmallHolder>();
      auto rows = root.initRows(2);
      for (int r = 0; r < 2; r++) {
        auto inner = rows[r].initInner(count);
        for (int i = 0; i < count; i++) inner[i].setA(0x5500000000000000ull + r * 10 + i);
      }
      auto up = mb.getRoot<NestWideHolder>().getRows();
      auto inner0 = up[0].getInner();
      auto inner1 = up[1].getInner();
      (void)inner0.size();
      (void)inner1.size();
    } else if (scenario == "matrix") {
      auto root = mb.initRoot<MatrixSmall>();
      auto rows = root.initRows(2);
      for (int r = 0; r < 2; r++) {
        auto inner = rows.init(r, count);
        for (int i = 0; i < count; i++) inner[i].setA(0x6600000000000000ull + r * 10 + i);
      }
      auto up = mb.getRoot<MatrixWide>().getRows();
      auto row0 = up[0];
      auto row1 = up[1];
      (void)row0.size();
      (void)row1.size();
    } else if (scenario == "cap") {
      if (argc < 7) return 2;
      auto fs = kj::newDiskFilesystem();
      SchemaParser schemaParser;
      auto parsed = schemaParser.parseFromDirectory(
          fs->getCurrent(), kj::Path::parse(argv[6]), nullptr);
      StructSchema fromSchema = parsed.getNested("TinyHolder").asStruct();
      StructSchema toSchema = parsed.getNested("HugeHolder").asStruct();
      DynamicStruct::Builder root = mb.initRoot<DynamicStruct>(fromSchema);
      DynamicList::Builder items = root.init("items", count).as<DynamicList>();
      for (int i = 0; i < count; i++) {
        items[i].as<DynamicStruct>().set("a", static_cast<uint64_t>(i + 1));
      }
      DynamicStruct::Builder upgraded = mb.getRoot<DynamicStruct>(toSchema);
      (void)upgraded.get("items").as<DynamicList>().size();
    } else {
      return 2;
    }
  } catch (const kj::Exception& e) {
    fprintf(stderr, "%s\n", e.getDescription().cStr());
    writeMessageToFd(1, mb);
    return 3;
  }
  writeMessageToFd(1, mb);
  return 0;
}
