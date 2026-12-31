import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CapnpError,
  DynamicCapability,
  DynamicCapabilityServer,
  DynamicEnum,
  DynamicList,
  type DynamicOrphan,
  type DynamicSetValue,
  DynamicStruct,
  DynamicValue,
  ElemSize,
  HasMode,
  type InterfaceMethod,
  ListSchema,
  Message,
  MessageBuilder,
  SchemaLoader,
  Type,
  canonicalizeFlat,
  WireKind,
  wpKind,
  wpMakeCap,
  wpMakeStruct,
  storeU32,
  deepCopyPtrToSlot,
  newDynamicListOrphan,
  newDynamicStructOrphan,
  stringify,
} from "../src/index.ts";
import { DynamicListBuilder } from "../src/dynamic.ts";
import { loadU32 } from "../src/endian.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const goldenDir = join(here, "golden");
const hasCapnp = spawnSync("capnp", ["--version"]).status === 0;

function readGolden(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(goldenDir, name)));
}

describe("DynamicStruct / DynamicList / DynamicEnum / DynamicCapability", () => {
  test("rejects a list whose wire elements are narrower than its schema", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const schema = loader.resolveStruct("KitchenSink");
    // `defaultNums` is pointer slot 3 and has type `List(Int32)`. The element
    // size is checked when the list is read, even with no elements, as in
    // C++ `readListPointer`.
    for (const [esize, count, bytes] of [
      [ElemSize.Byte, 1, 1],
      [ElemSize.Byte, 0, 1],
      [ElemSize.TwoBytes, 0, 2],
      [ElemSize.Bit, 0, 1],
      [ElemSize.Void, 0, 0],
    ] as const) {
      const builder = new MessageBuilder();
      builder.initRoot(0, 4).initPrimList(3, esize, count, bytes);
      const sink = DynamicStruct.fromMessage(Message.fromFlat(builder.toFlat()), schema);
      expect(() => sink.get("defaultNums")).toThrow(CapnpError);
      try {
        sink.get("defaultNums");
      } catch (err) {
        expect((err as CapnpError).code).toBe("SCHEMA");
      }
    }

    const wide = new MessageBuilder();
    wide.initRoot(0, 4).initPrimList(3, ElemSize.EightBytes, 0, 8);
    const ok = DynamicStruct.fromMessage(Message.fromFlat(wide.toFlat()), schema);
    expect(ok.get("defaultNums").asList().size()).toBe(0);
  });

  test.skipIf(!hasCapnp)("list element width errors match capnp decode", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const schema = loader.resolveStruct("KitchenSink");
    const file = join(repoRoot, "schema/dynamic-kitchen.capnp");
    for (const [esize, count, bytes] of [
      [ElemSize.Byte, 0, 1],
      [ElemSize.Byte, 2, 1],
      [ElemSize.TwoBytes, 0, 2],
      [ElemSize.FourBytes, 0, 4],
      [ElemSize.EightBytes, 0, 8],
      [ElemSize.Bit, 0, 1],
      [ElemSize.Pointer, 0, 8],
      [ElemSize.Void, 0, 0],
    ] as const) {
      const builder = new MessageBuilder();
      builder.initRoot(9, 15).initPrimList(3, esize, count, bytes);
      const flat = builder.toFlat();
      const cli = spawnSync("capnp", ["decode", "--short", file, "KitchenSink"], {
        input: Buffer.from(flat),
      });
      let threw = false;
      try {
        DynamicStruct.fromMessage(Message.fromFlat(flat), schema).get("defaultNums");
      } catch {
        threw = true;
      }
      expect(threw).toBe(cli.status !== 0);
    }
  });

  test("setTextBytes rejects an out-of-range list index", () => {
    const list = DynamicListBuilder.empty(
      new MessageBuilder(),
      ListSchema.of(Type.TEXT),
    );

    expect(() => list.setTextBytes(0, Uint8Array.of(0x78))).toThrow("index");
  });

  test("decodes AddressBook golden and builds canonical byte-identical message", () => {
    const loader = SchemaLoader.fromCgr(readGolden("addressbook.cgr.bin"));
    const bookSchema = loader.resolveStruct("AddressBook");
    const msg = Message.fromFlat(readGolden("addressbook.bin"));
    const book = DynamicStruct.fromMessage(msg, bookSchema);

    const people = book.get("people").asList();
    expect(people.size()).toBe(2);

    const alice = people.get(0).asStruct();
    expect(alice.get("id").asUInt32()).toBe(123);
    expect(alice.get("name").asText()).toBe("Alice");
    expect(alice.get("email").asText()).toBe("alice@example.com");
    const alicePhones = alice.get("phones").asList();
    expect(alicePhones.size()).toBe(1);
    expect(alicePhones.get(0).asStruct().get("number").asText()).toBe("555-1212");
    expect(alicePhones.get(0).asStruct().get("type").asEnum().getName()).toBe(
      "mobile",
    );
    const aliceEmp = alice.get("employment").asStruct();
    expect(aliceEmp.which()?.name).toBe("school");
    expect(aliceEmp.get("school").asText()).toBe("MIT");
    expect(() => aliceEmp.get("employer")).toThrow(CapnpError);

    const bob = people.get(1).asStruct();
    expect(bob.get("id").asUInt32()).toBe(456);
    const bobEmp = bob.get("employment").asStruct();
    expect(bobEmp.which()?.name).toBe("unemployed");
    expect(bobEmp.has("unemployed", HasMode.NON_NULL)).toBe(true);
    expect(bobEmp.has("unemployed", HasMode.NON_DEFAULT)).toBe(false);

    // Build the exact same AddressBook dynamically and verify canonical parity
    const b = new MessageBuilder();
    const outBook = DynamicStruct.initRoot(b, bookSchema);
    const outPeople = outBook.init("people", 2).asList();

    const outAlice = outPeople.get(0).asStruct();
    outAlice.set("id", 123);
    outAlice.set("name", "Alice");
    outAlice.set("email", "alice@example.com");
    const outAlicePhones = outAlice.init("phones", 1).asList();
    outAlicePhones.get(0).asStruct().set("number", "555-1212");
    outAlicePhones.get(0).asStruct().set("type", "mobile");
    outAlice.get("employment").asStruct().set("school", "MIT");

    const outBob = outPeople.get(1).asStruct();
    outBob.set("id", 456);
    outBob.set("name", "Bob");
    outBob.set("email", "bob@example.com");
    const outBobPhones = outBob.init("phones", 2).asList();
    outBobPhones.get(0).asStruct().set("number", "555-4567");
    outBobPhones.get(0).asStruct().set("type", "home");
    outBobPhones.get(1).asStruct().set("number", "555-7654");
    outBobPhones.get(1).asStruct().set("type", "work");
    outBob.get("employment").asStruct().set("unemployed", null);

    expect(canonicalizeFlat(b.toFlat())).toEqual(
      readGolden("addressbook.canonical.bin"),
    );
  });

  test("reads KitchenSink extremes, nested lists, groups, unions, generics, and consts", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const fileId = loader.requestedFiles()[0]!.id;
    const sinkSchema = loader.resolveStruct("KitchenSink");

    const fromGolden = DynamicStruct.fromMessage(
      Message.fromFlat(readGolden("dynamic-kitchen-extreme.bin")),
      sinkSchema,
    );
    const fromConst = DynamicValue.fromConst(
      loader.getConst(loader.findRootSymbol("extremeConst", fileId)),
    ).asStruct();

    for (const sink of [fromGolden, fromConst]) {
      expect(sink.get("flag").asBool()).toBe(true);
      expect(sink.get("flagDefaultTrue").asBool()).toBe(false);
      expect(sink.get("i8").asInt8()).toBe(-128);
      expect(sink.get("i16").asInt16()).toBe(32767);
      expect(sink.get("i32").asInt32()).toBe(-2147483648);
      expect(sink.get("i64").asInt64()).toBe(-9223372036854775808n);
      expect(sink.get("u8").asUInt8()).toBe(255);
      expect(sink.get("u16").asUInt16()).toBe(65535);
      expect(sink.get("u32").asUInt32()).toBe(4294967295);
      expect(sink.get("u64").asUInt64()).toBe(18446744073709551615n);
      expect(Number.isNaN(sink.get("f32").asFloat32())).toBe(true);
      expect(sink.get("f64").asFloat64()).toBe(-Infinity);
      expect(sink.get("title").asText()).toBe('Hello\n"Cap\'n"\tProto');
      expect(sink.get("raw").asData()).toEqual(
        new Uint8Array([
          0x00, 0x01, 0x02, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1f,
          0x20, 0x7f, 0x80, 0xfe, 0xff,
        ]),
      );
      expect(sink.get("priority").asEnum().getName()).toBe("critical");

      const matrix = sink.get("matrix").asList();
      expect(matrix.size()).toBe(3);
      expect(matrix.get(0).asList().toArray().map((x) => x.asInt32())).toEqual([
        1, -2, 3,
      ]);
      expect(matrix.get(1).asList().size()).toBe(0);
      expect(matrix.get(2).asList().toArray().map((x) => x.asInt32())).toEqual([
        2147483647, -2147483648,
      ]);

      const flags = sink.get("flags").asList();
      expect(flags.toArray().map((x) => x.asBool())).toEqual([
        true,
        false,
        true,
        true,
        false,
        false,
        true,
        false,
        true,
      ]);
      expect(sink.get("voids").asList().size()).toBe(3);

      const meta = sink.get("meta").asStruct();
      expect(meta.get("author").asText()).toBe("Grace");
      expect(meta.get("revision").asUInt32()).toBe(7);
      expect(meta.get("nested").asStruct().get("ok").asBool()).toBe(false);
      expect(meta.get("nested").asStruct().get("score").asFloat64()).toBe(
        Infinity,
      );

      expect(sink.which()?.name).toBe("detail");
      const detail = sink.get("detail").asStruct();
      expect(detail.get("detailId").asUInt32()).toBe(404);
      expect(detail.get("detailName").asText()).toBe("missing");

      const source = sink.get("source").asStruct();
      expect(source.which()?.name).toBe("inlineData");
      expect(source.get("inlineData").asData()).toEqual(
        new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
      );

      const strBox = sink.get("stringBox").asStruct();
      expect(strBox.get("label").asText()).toBe("str-env");
      expect(strBox.get("payload").asText()).toBe("inside");
      expect(
        strBox
          .get("items")
          .asList()
          .toArray()
          .map((e) => e.asStruct().get("value").asText()),
      ).toEqual(["one", "two"]);

      const tagBox = sink.get("tagBox").asStruct();
      expect(tagBox.get("payload").asStruct().get("key").asText()).toBe("inner");
      expect(tagBox.get("payload").asStruct().get("code").asInt32()).toBe(11);
    }

    const greetings = DynamicValue.fromConst(
      loader.getConst(loader.findRootSymbol("greetingList", fileId)),
    ).asList();
    expect(greetings.toArray().map((x) => x.asText())).toEqual([
      "ni hao",
      "shalom",
      "hello",
    ]);
  });

  test("honors scalar and pointer schema defaults, clear, HasMode, and annotations", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const sinkSchema = loader.resolveStruct("KitchenSink");
    const tagSchema = loader.resolveStruct("Tag");
    const fileId = loader.requestedFiles()[0]!.id;
    const docTag = loader.getAnnotation(loader.findRootSymbol("docTag", fileId));
    const weight = loader.getAnnotation(loader.findRootSymbol("weight", fileId));

    expect(DynamicValue.fromAnnotation(tagSchema.getAnnotation(docTag)).asText()).toBe(
      "tag-struct",
    );
    expect(DynamicValue.fromAnnotation(tagSchema.getAnnotation(weight)).asInt32()).toBe(
      7,
    );

    const b = new MessageBuilder();
    const sink = DynamicStruct.initRoot(b, sinkSchema);
    const reader = sink.asReader();

    expect(reader.get("flagDefaultTrue").asBool()).toBe(true);
    expect(reader.has("flagDefaultTrue", HasMode.NON_NULL)).toBe(true);
    expect(reader.has("flagDefaultTrue", HasMode.NON_DEFAULT)).toBe(false);
    expect(reader.get("i32").asInt32()).toBe(-100000);
    expect(reader.get("i64").asInt64()).toBe(-9007199254740993n);
    expect(reader.get("u64").asUInt64()).toBe(9007199254740995n);
    expect(reader.get("f32").asFloat32()).toBe(1.5);
    expect(reader.get("f64").asFloat64()).toBe(-2.25);
    expect(reader.get("priority").asEnum().getName()).toBe("normal");
    expect(reader.get("title").asText()).toBe("untitled");
    expect(reader.get("raw").asData()).toEqual(new Uint8Array([0xca, 0xfe]));
    expect(reader.has("defaultTag")).toBe(false);
    expect(reader.get("defaultTag").asStruct().get("key").asText()).toBe("preset");
    expect(reader.get("defaultTag").asStruct().get("code").asInt32()).toBe(99);
    expect(
      reader
        .get("defaultNums")
        .asList()
        .toArray()
        .map((x) => x.asInt32()),
    ).toEqual([10, -20, 30]);

    // Builder.get on unset struct field copies schema default into arena
    const mutableDefaultTag = sink.get("defaultTag").asStruct();
    expect(sink.has("defaultTag")).toBe(true);
    expect(mutableDefaultTag.get("key").asText()).toBe("preset");
    mutableDefaultTag.set("code", 500);
    expect(sink.asReader().get("defaultTag").asStruct().get("code").asInt32()).toBe(
      500,
    );

    sink.set("i32", 42);
    expect(sink.has("i32", HasMode.NON_DEFAULT)).toBe(true);
    sink.clear("i32");
    expect(sink.has("i32", HasMode.NON_DEFAULT)).toBe(false);
    expect(sink.get("i32").asInt32()).toBe(-100000);

    sink.clear("defaultTag");
    expect(sink.has("defaultTag")).toBe(false);
  });

  test("handles schema evolution: truncated structs, unknown union/enum, and list up/downgrade", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const sinkSchema = loader.resolveStruct("KitchenSink");
    const tagSchema = loader.resolveStruct("Tag");
    const prioSchema = loader.resolve("Priority").asEnum();

    // 1. Older writer wrote a 1-data, 0-pointer struct; KitchenSink reads defaults past end
    const oldBuilder = new MessageBuilder();
    const oldRoot = oldBuilder.initRoot(1, 0);
    oldRoot.setBool(8, true); // flag @1 is bit 8 (Wait: nothing @0 Void, flag @1 bit 0)
    oldRoot.setBool(0, true);
    const evolved = DynamicStruct.fromMessage(
      Message.fromFlat(oldBuilder.toFlat()),
      sinkSchema,
    );
    expect(evolved.get("flag").asBool()).toBe(true);
    expect(evolved.get("i64").asInt64()).toBe(-9007199254740993n);
    expect(evolved.get("defaultTag").asStruct().get("key").asText()).toBe("preset");

    // 2. Newer writer set an unknown union discriminant and unknown enum ordinal
    const futureBuilder = new MessageBuilder();
    const futureSink = DynamicStruct.initRoot(futureBuilder, sinkSchema);
    futureSink.sb.setU16(sinkSchema.discriminantOffset * 2, 99);
    futureSink.set("priority", new DynamicEnum(prioSchema, 77));
    const futureReader = DynamicStruct.fromMessage(
      Message.fromFlat(futureBuilder.toFlat()),
      sinkSchema,
    );
    expect(futureReader.which()).toBeNull();
    expect(futureReader.has("none")).toBe(false);
    expect(futureReader.has("note")).toBe(false);
    expect(futureReader.get("priority").asEnum().getEnumerant()).toBeNull();
    expect(futureReader.get("priority").asEnum().getRaw()).toBe(77);

    // 3. List upgrades and downgrades through DynamicList
    const listTagSchema = ListSchema.of(tagSchema.asType());
    const listTextSchema = sinkSchema.getFieldByName("wordGrid").getType().asList().getListElementType();

    // Pointer list List(Text) upgraded to List(Tag) (key @0 is ptr 0, code @1 gets default -42)
    const lbMsg = new MessageBuilder();
    const rootSb = lbMsg.initRoot(0, 3);
    const ptrSlots = rootSb.initPointerList(0, 2);
    // Write two texts into pointer list slots
    const tmpTextMsg = new MessageBuilder();
    const tmpSb = tmpTextMsg.initRoot(0, 2);
    tmpSb.setText(0, "upgraded-0");
    tmpSb.setText(1, "upgraded-1");
    const tmpParsed = Message.fromFlat(tmpTextMsg.toFlat()).root();
    deepCopyPtrToSlot(lbMsg, ptrSlots.add(0), tmpParsed.getP(0), 0);
    deepCopyPtrToSlot(lbMsg, ptrSlots.add(1), tmpParsed.getP(1), 0);

    // Void list at ptr 1, Bool list at ptr 2
    lbMsg.writeListPtr(rootSb.seg, rootSb.word + 1, rootSb.seg, rootSb.word + 2, ElemSize.Void, 3);
    rootSb.initPrimList(2, ElemSize.Bit, 4, 1, new Uint8Array([0b1010]));

    const upParsed = Message.fromFlat(lbMsg.toFlat()).root();
    const upgradedTags = new DynamicList.Reader(listTagSchema, upParsed.getP(0));
    expect(upgradedTags.size()).toBe(2);
    expect(upgradedTags.get(0).asStruct().get("key").asText()).toBe("upgraded-0");
    expect(upgradedTags.get(0).asStruct().get("code").asInt32()).toBe(-42);
    expect(upgradedTags.get(1).asStruct().get("key").asText()).toBe("upgraded-1");

    const upgradedVoids = new DynamicList.Reader(listTagSchema, upParsed.getP(1));
    expect(upgradedVoids.size()).toBe(3);
    expect(upgradedVoids.get(0).asStruct().get("key").asText()).toBe("default-key");
    expect(upgradedVoids.get(0).asStruct().get("code").asInt32()).toBe(-42);

    expect(() => new DynamicList.Reader(listTagSchema, upParsed.getP(2))).toThrow(CapnpError);

    // Composite List(Tag) downgraded to List(Text) reads field @0 (key)
    const compMsg = new MessageBuilder();
    const compSink = DynamicStruct.initRoot(compMsg, sinkSchema);
    const tagsBuilder = compSink.init("tags", 2).asList();
    tagsBuilder.get(0).asStruct().set("key", "k0");
    tagsBuilder.get(1).asStruct().set("key", "k1");
    const compRoot = Message.fromFlat(compMsg.toFlat()).root();
    const tagsField = sinkSchema.getFieldByName("tags");
    const downgradedTexts = new DynamicList.Reader(
      listTextSchema,
      compRoot.getP(tagsField.offset),
    );
    expect(downgradedTexts.toArray().map((x) => x.asText())).toEqual(["k0", "k1"]);

    // 4. Cross-width primitive list evolution in DynamicList.Reader
    const primEvoMsg = new MessageBuilder();
    const primRoot = primEvoMsg.initRoot(0, 3);
    primRoot.initPrimList(
      0,
      ElemSize.FourBytes,
      2,
      4,
      new Uint8Array([0x79, 0x56, 0x34, 0x12, 0x05, 0x00, 0x00, 0x00]),
    );
    primRoot.initPrimList(1, ElemSize.Byte, 2, 1, new Uint8Array([0xab, 0xcd]));
    primRoot.initPrimList(2, ElemSize.Bit, 2, 1, new Uint8Array([0b10]));
    const primParsed = Message.fromFlat(primEvoMsg.toFlat()).root();

    const u32AsU8 = new DynamicList.Reader(ListSchema.of(Type.UINT8), primParsed.getP(0));
    expect(u32AsU8.get(0).asUInt8()).toBe(0x79);
    expect(u32AsU8.get(1).asUInt8()).toBe(0x05);
    const u32AsU16 = new DynamicList.Reader(ListSchema.of(Type.UINT16), primParsed.getP(0));
    expect(u32AsU16.get(0).asUInt16()).toBe(0x5679);
    const u32AsBool = new DynamicList.Reader(ListSchema.of(Type.BOOL), primParsed.getP(0));
    expect(u32AsBool.get(0).asBool()).toBe(true);
    expect(u32AsBool.get(1).asBool()).toBe(false);
    const u32AsVoid = new DynamicList.Reader(ListSchema.of(Type.VOID), primParsed.getP(0));
    expect(u32AsVoid.get(0).asVoid()).toBeUndefined();

    expect(() => new DynamicList.Reader(ListSchema.of(Type.UINT32), primParsed.getP(1))).toThrow(
      CapnpError,
    );
    expect(() => new DynamicList.Reader(ListSchema.of(Type.VOID), primParsed.getP(2))).toThrow(
      CapnpError,
    );

    // 5. DynamicStructBuilder in-place upgrades of smaller composite & non-composite struct lists + root
    const upgBuilder = new MessageBuilder();
    const upgRoot = DynamicStruct.upgradeRoot(
      upgBuilder,
      Message.fromFlat(oldBuilder.toFlat()),
      sinkSchema,
    );
    expect(upgRoot.asReader().get("flag").asBool()).toBe(true);
    upgRoot.set("i64", 123456n);
    expect(upgRoot.asReader().get("i64").asInt64()).toBe(123456n);

    // Smaller composite list (1 dword, 0 pwords) inside tags slot upgraded to Tag (1 dword, 1 pword)
    const oldListEl = upgRoot.sb.initCompositeList(tagsField.offset, 1, 1, 0);
    oldListEl.setU32(0, (77 ^ -42) >>> 0); // Tag.code default = -42
    const upgradedTagsB = upgRoot.get("tags").asList();
    upgradedTagsB.get(0).asStruct().set("key", "added-key");
    expect(upgRoot.asReader().get("tags").asList().get(0).asStruct().get("key").asText()).toBe("added-key");
    expect(upgRoot.asReader().get("tags").asList().get(0).asStruct().get("code").asInt32()).toBe(77);

    // Non-composite pointer list List(Text) upgraded in place to List(Tag)
    const textPtrSlots = upgRoot.sb.initPointerList(tagsField.offset, 1);
    deepCopyPtrToSlot(upgBuilder, textPtrSlots, tmpParsed.getP(0), 0);
    const upgradedFromPtrB = upgRoot.get("tags").asList();
    upgradedFromPtrB.get(0).asStruct().set("code", 321);
    expect(upgRoot.asReader().get("tags").asList().get(0).asStruct().get("key").asText()).toBe("upgraded-0");
    expect(upgRoot.asReader().get("tags").asList().get(0).asStruct().get("code").asInt32()).toBe(321);
  });

  test("supports disown/adopt orphans and DynamicCapability client/server", async () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const sinkSchema = loader.resolveStruct("KitchenSink");
    const tagSchema = loader.resolveStruct("Tag");
    const baseIface = loader.resolve("BaseService").asInterface();
    const subIface = loader.resolve("SubService").asInterface();

    const b = new MessageBuilder();
    const sink = DynamicStruct.initRoot(b, sinkSchema);
    const { orphan, builder: detachedTag } = newDynamicStructOrphan(b, tagSchema);
    detachedTag.set("key", "orphan-key");
    detachedTag.set("code", 777);
    sink.adopt("defaultTag", orphan);
    expect(() => sink.adopt("defaultTag", orphan)).toThrow(CapnpError);
    expect(sink.asReader().get("defaultTag").asStruct().get("key").asText()).toBe(
      "orphan-key",
    );

    const moved = sink.disown("defaultTag");
    expect(sink.has("defaultTag")).toBe(false);
    expect(moved.getReader().asStruct().get("code").asInt32()).toBe(777);
    sink.adopt("defaultTag", moved);
    expect(sink.has("defaultTag")).toBe(true);

    class ImplServer extends DynamicCapabilityServer {
      override call(
        method: InterfaceMethod,
        params: DynamicStruct.Reader,
        results: DynamicStruct.Builder,
      ): void {
        if (method.name === "ping") {
          results.set("reply", `pong:${params.get("msg").asText()}`);
        } else if (method.name === "compute") {
          const inp = params.get("input").asStruct();
          const out = results.init("output").asStruct();
          out.set("title", `${inp.get("key").asText()}#${inp.get("code").asInt32()}`);
        }
      }
    }

    const client = new DynamicCapability.Client(subIface, new ImplServer(subIface));
    const upcasted = client.upcast(baseIface);
    const pingRes = await upcasted.call("ping", (p) => p.set("msg", "hi"));
    expect(pingRes.get("reply").asText()).toBe("pong:hi");

    const compResult = await client.call("compute", (p) => {
      const inp = p.init("input").asStruct();
      inp.set("key", "job");
      inp.set("code", 9);
    });
    expect(compResult.get("output").asStruct().get("title").asText()).toBe("job#9");
  });

  test.skipIf(!hasCapnp)(
    "differential canonical parity with capnp encode on KitchenSink",
    () => {
      const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
      const sinkSchema = loader.resolveStruct("KitchenSink");

      const b = new MessageBuilder();
      const s = DynamicStruct.initRoot(b, sinkSchema);
      s.set("flag", true);
      s.set("i64", -9223372036854775808n);
      s.set("u64", 18446744073709551615n);
      s.set("f32", NaN);
      s.set("f64", -Infinity);
      s.set("title", "diff");
      s.set("raw", new Uint8Array([0, 255, 16]));
      s.set("priority", "high");
      s.set("matrix", [[4, -5], [6]]);
      s.get("meta").asStruct().set("author", "Ada");
      const d = s.init("detail").asStruct();
      d.set("detailId", 12);
      d.set("detailName", "ok");
      s.get("source").asStruct().set("uri", "https://capnproto.org");

      const tsCanonical = canonicalizeFlat(b.toFlat());

      const textInput = `(
        flag = true,
        i64 = -9223372036854775808,
        u64 = 18446744073709551615,
        f32 = nan,
        f64 = -inf,
        title = "diff",
        raw = 0x"00ff10",
        priority = high,
        matrix = [[4, -5], [6]],
        meta = (author = "Ada"),
        detail = (detailId = 12, detailName = "ok"),
        source = (uri = "https://capnproto.org")
      )`;
      const enc = spawnSync(
        "capnp",
        ["encode", join(repoRoot, "schema/dynamic-kitchen.capnp"), "KitchenSink"],
        { input: Buffer.from(textInput, "utf-8") },
      );
      expect(enc.status).toBe(0);
      const canon = spawnSync(
        "capnp",
        ["convert", "binary:canonical"],
        { input: enc.stdout },
      );
      expect(canon.status).toBe(0);

      expect(tsCanonical).toEqual(new Uint8Array(canon.stdout));
    },
  );
});

describe("dynamic list builder storage", () => {
  test("Data init returns a view of the message bytes", () => {
    const { builder: list } = newDynamicListOrphan(
      new MessageBuilder(),
      ListSchema.of(Type.DATA),
      1,
    );
    const view = list.init(0, 4).asData();
    view[0] = 9;
    view[1] = 8;
    view[2] = 7;
    view[3] = 6;
    expect([...list.get(0).asData()]).toEqual([9, 8, 7, 6]);
  });

  test("a primitive write on a composite list uses each struct data section", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    const first = root.initCompositeList(0, 2, 2, 0);
    first.setU32(0, 0x11111111);
    first.setU32(4, 0xaaaaaaaa);
    const second = first.nextElement();
    second.setU32(0, 0x33333333);
    second.setU32(4, 0xbbbbbbbb);

    const list = DynamicList.Builder.fromResolvedOrphan(
      b,
      ListSchema.of(Type.UINT32),
      b.resolveSlot(root.slot(0)),
    );
    list.set(1, 0x22222222);

    const bytes = b.segBytes(list.seg);
    const base = list.word * 8;
    expect(loadU32(bytes, base)).toBe(0x11111111);
    expect(loadU32(bytes, base + 4)).toBe(0xaaaaaaaa);
    expect(loadU32(bytes, base + 16)).toBe(0x22222222);
    expect(loadU32(bytes, base + 20)).toBe(0xbbbbbbbb);
    expect(list.asReader().get(0).asUInt32()).toBe(0x11111111);
    expect(list.asReader().get(1).asUInt32()).toBe(0x22222222);
  });

  test("a primitive write uses the wire element stride", () => {
    const b = new MessageBuilder();
    const root = b.initRoot(0, 1);
    const payload = new Uint8Array(8);
    new DataView(payload.buffer).setUint32(0, 0xaaaabbbb, true);
    new DataView(payload.buffer).setUint32(4, 0xccccdddd, true);
    root.initPrimList(0, ElemSize.FourBytes, 2, 4, payload);

    const list = DynamicList.Builder.fromResolvedOrphan(
      b,
      ListSchema.of(Type.UINT16),
      b.resolveSlot(root.slot(0)),
    );
    list.set(1, 0x1234);

    const bytes = b.segBytes(list.seg);
    const base = list.word * 8;
    expect(loadU32(bytes, base)).toBe(0xaaaabbbb);
    expect(loadU32(bytes, base + 4)).toBe(0xcccc1234);
    expect(list.asReader().get(1).asUInt16()).toBe(0x1234);
  });

  test("set and init check composite element size, including primitive upgrades", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const tag = loader.resolveStruct("Tag");
    // Tag is one data word plus one pointer. Upgrading a data primitive
    // yields one data word and no pointers; upgrading a pointer list yields
    // no data words and one pointer. Neither fits Tag.
    expect(tag.dataWordCount).toBe(1);
    expect(tag.pointerCount).toBe(1);

    function expectSchema(fn: () => void): void {
      try {
        fn();
        throw new Error("expected SCHEMA");
      } catch (e) {
        if (e instanceof Error && e.message === "expected SCHEMA") throw e;
        expect(e).toBeInstanceOf(CapnpError);
        expect((e as CapnpError).code).toBe("SCHEMA");
      }
    }

    const small = new MessageBuilder();
    const smallRoot = small.initRoot(0, 1);
    const dataOnly = smallRoot.initCompositeList(0, 2, 1, 0);
    dataOnly.setU32(0, 0x11111111);
    dataOnly.nextElement().setU32(0, 0x22222222);
    const tags = DynamicList.Builder.fromResolvedOrphan(
      small,
      ListSchema.of(tag.asType()),
      small.resolveSlot(smallRoot.slot(0)),
    );
    const srcMsg = new MessageBuilder();
    const src = DynamicStruct.initRoot(srcMsg, tag);
    src.set("key", "spill");
    src.set("code", 7);
    expectSchema(() => tags.set(0, src));
    const smallBytes = small.segBytes(tags.seg);
    const smallBase = tags.word * 8;
    expect(loadU32(smallBytes, smallBase)).toBe(0x11111111);
    expect(loadU32(smallBytes, smallBase + 8)).toBe(0x22222222);

    // C++ 1.6.1 getWritableListPointer refuses to open these lists at all.
    expectSchema(() =>
      DynamicList.Builder.fromResolvedOrphan(
        small,
        ListSchema.of(Type.DATA),
        small.resolveSlot(smallRoot.slot(0)),
      ),
    );
    expect(loadU32(smallBytes, smallBase)).toBe(0x11111111);
    expect(loadU32(smallBytes, smallBase + 8)).toBe(0x22222222);

    const pointers = new MessageBuilder();
    const pointerRoot = pointers.initRoot(0, 1);
    pointerRoot.initCompositeList(0, 2, 0, 1);
    expectSchema(() =>
      DynamicList.Builder.fromResolvedOrphan(
        pointers,
        ListSchema.of(Type.UINT32),
        pointers.resolveSlot(pointerRoot.slot(0)),
      ),
    );
    const pointerTags = DynamicList.Builder.fromResolvedOrphan(
      pointers,
      ListSchema.of(tag.asType()),
      pointers.resolveSlot(pointerRoot.slot(0)),
    );
    expectSchema(() => pointerTags.set(0, src));

    // A data primitive upgraded far enough to keep a pointer: init and set
    // write the pointer section and leave the data word alone.
    const wide = new MessageBuilder();
    const wideRoot = wide.initRoot(0, 1);
    const wideEl = wideRoot.initCompositeList(0, 2, 1, 1);
    wideEl.setU32(0, 0xabcdef01);
    wideEl.nextElement().setU32(0, 0x22222222);
    const dataList = DynamicList.Builder.fromResolvedOrphan(
      wide,
      ListSchema.of(Type.DATA),
      wide.resolveSlot(wideRoot.slot(0)),
    );
    const view = dataList.init(0, 4).asData();
    view[0] = 9;
    view[1] = 8;
    view[2] = 7;
    view[3] = 6;
    dataList.set(1, new Uint8Array([1, 2, 3, 4]));
    const wideBytes = wide.segBytes(dataList.seg);
    const wideBase = dataList.word * 8;
    expect(loadU32(wideBytes, wideBase)).toBe(0xabcdef01);
    expect(loadU32(wideBytes, wideBase + 16)).toBe(0x22222222);
    expect([...dataList.get(0).asData()]).toEqual([9, 8, 7, 6]);
    expect([...dataList.get(1).asData()]).toEqual([1, 2, 3, 4]);
  });

  test("a pointer or void list does not open as List(Bool) and is not written", () => {
    const nonBit =
      "expected oldSize == ElementSize::BIT [(can't stringify) == (can't stringify)]; Schema mismatch: Found non-bit list where bit list was expected.";
    const b = new MessageBuilder();
    const root = b.initRoot(0, 2);
    const pointers = root.initPointerList(0, 1);
    b.storeW(pointers.seg, pointers.word, 0xdeadbeef12345678n);
    root.initPrimList(1, ElemSize.Void, 4, 0);
    const segBefore = b.segBytes(0).slice();
    for (const slot of [0, 1]) {
      let err: unknown;
      try {
        DynamicList.Builder.fromResolvedOrphan(b, ListSchema.of(Type.BOOL), b.resolveSlot(root.slot(slot)));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CapnpError);
      expect((err as CapnpError).code).toBe("SCHEMA");
      expect((err as CapnpError).message).toBe(nonBit);
    }
    expect([...b.segBytes(0)]).toEqual([...segBefore]);

    const bits = new MessageBuilder();
    const bitRoot = bits.initRoot(0, 1);
    const bitList = DynamicList.Builder.allocateAtSlot(
      bits,
      bitRoot.slot(0),
      ListSchema.of(Type.BOOL),
      3,
    );
    bitList.set(0, true);
    expect(bitList.get(0).asBool()).toBe(true);
    expect(bitList.get(1).asBool()).toBe(false);
  });

  test("List(List(Struct)) get upgrades an older inner struct list", () => {
    const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
    const tag = loader.resolveStruct("Tag");
    const innerSchema = ListSchema.of(tag.asType());
    const outerSchema = ListSchema.of(innerSchema.asType());
    const wireCode = (77 ^ -42) >>> 0;

    const small = new MessageBuilder();
    const smallRoot = small.initRoot(0, 1);
    const smallRows = smallRoot.initPointerList(0, 1);
    const smallInner = DynamicList.Builder.allocateCompositeAtSlot(
      small,
      smallRows,
      innerSchema,
      1,
      1,
      0,
    );
    storeU32(small.segBytes(smallInner.seg), smallInner.word * 8, wireCode);
    const smallOuter = DynamicList.Builder.fromResolvedOrphan(
      small,
      outerSchema,
      small.resolveSlot(smallRoot.slot(0)),
    );
    const smallRow = smallOuter.get(0).asList();
    smallRow.get(0).asStruct().set("key", "added-key");
    expect(smallRow.get(0).asStruct().get("key").asText()).toBe("added-key");
    expect(smallRow.get(0).asStruct().get("code").asInt32()).toBe(77);

    const prim = new MessageBuilder();
    const primRoot = prim.initRoot(0, 1);
    const primRows = primRoot.initPointerList(0, 1);
    const u32 = DynamicList.Builder.allocateAtSlot(
      prim,
      primRows,
      ListSchema.of(Type.UINT32),
      1,
    );
    u32.set(0, wireCode);
    const primOuter = DynamicList.Builder.fromResolvedOrphan(
      prim,
      outerSchema,
      prim.resolveSlot(primRoot.slot(0)),
    );
    const primRow = primOuter.get(0).asList();
    primRow.get(0).asStruct().set("key", "from-prim");
    expect(primRow.get(0).asStruct().get("key").asText()).toBe("from-prim");
    expect(primRow.get(0).asStruct().get("code").asInt32()).toBe(77);
  });
});

describe("DynamicList.Builder.adopt", () => {
  const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
  const tag = loader.resolveStruct("Tag");
  const opts = loader.resolveStruct("JsonFlattenOptions");
  const prio = loader.resolve("Priority").asEnum();
  const base = loader.resolve("BaseService").asInterface();
  const sub = loader.resolve("SubService").asInterface();
  const i32List = ListSchema.of(Type.INT32);
  const textList = ListSchema.of(Type.TEXT);

  function disownOne(b: MessageBuilder, schema: ListSchema, value?: DynamicSetValue) {
    const { builder: list } = newDynamicListOrphan(b, schema, 1);
    if (value !== undefined) list.set(0, value);
    return list.disown(0);
  }

  const sources: Record<string, (b: MessageBuilder) => DynamicOrphan> = {
    void: (b) => disownOne(b, ListSchema.of(Type.VOID)),
    bool: (b) => disownOne(b, ListSchema.of(Type.BOOL), true),
    int: (b) => disownOne(b, i32List, 7),
    float: (b) => disownOne(b, ListSchema.of(Type.FLOAT64), 2.5),
    enum: (b) => disownOne(b, ListSchema.of(prio.asType()), new DynamicEnum(prio, 2)),
    text: (b) => disownOne(b, textList, "hi"),
    data: (b) => disownOne(b, ListSchema.of(Type.DATA), new Uint8Array([1, 2])),
    "List(Int32)": (b) => {
      const { orphan, builder } = newDynamicListOrphan(b, i32List, 2);
      builder.set(0, 5);
      builder.set(1, -6);
      return orphan;
    },
    "List(Text)": (b) => {
      const { orphan, builder } = newDynamicListOrphan(b, textList, 1);
      builder.set(0, "t");
      return orphan;
    },
    Tag: (b) => {
      const { orphan, builder } = newDynamicStructOrphan(b, tag);
      builder.set("key", "k");
      builder.set("code", 3);
      return orphan;
    },
    JsonFlattenOptions: (b) => {
      const { orphan, builder } = newDynamicStructOrphan(b, opts);
      builder.set("prefix", "p");
      return orphan;
    },
    SubService: (b) =>
      disownOne(b, ListSchema.of(sub.asType()), new DynamicCapability.Client(sub, 0)),
  };

  // Element kind, the orphans capnp 1.6.1 `DynamicList::Builder::adopt`
  // accepts, and the element printed after each accepted adopt.
  const targets: [string, ListSchema, Record<string, string>][] = [
    ["Void", ListSchema.of(Type.VOID), { void: "void" }],
    ["Bool", ListSchema.of(Type.BOOL), { bool: "true" }],
    ["Int32", i32List, { int: "7" }],
    ["Float64", ListSchema.of(Type.FLOAT64), { int: "7", float: "2.5" }],
    ["Priority", ListSchema.of(prio.asType()), { enum: "high" }],
    ["Text", textList, { text: '"hi"' }],
    ["Data", ListSchema.of(Type.DATA), { data: '"\\001\\002"' }],
    ["List(Int32)", ListSchema.of(i32List.asType()), { "List(Int32)": "[5, -6]" }],
    ["Tag", ListSchema.of(tag.asType()), { Tag: '(key = "k", code = 3)' }],
    ["BaseService", ListSchema.of(base.asType()), { SubService: "<external capability>" }],
  ];

  for (const [name, schema, accepted] of targets) {
    test(`List(${name}) accepts and rejects orphans like capnp`, () => {
      for (const [source, make] of Object.entries(sources)) {
        const b = new MessageBuilder();
        const { builder: list } = newDynamicListOrphan(b, schema, 1);
        const orphan = make(b);
        const expected = accepted[source];
        if (expected === undefined) {
          const before = stringify(orphan.getReader());
          const slot = stringify(list.asReader().get(0));
          expect(() => list.adopt(0, orphan), `${name} <- ${source}`).toThrow(CapnpError);
          expect(orphan.isAlive, `${name} <- ${source}`).toBe(true);
          expect(stringify(orphan.getReader())).toBe(before);
          expect(stringify(list.asReader().get(0))).toBe(slot);
        } else {
          list.adopt(0, orphan);
          expect(orphan.isAlive, `${name} <- ${source}`).toBe(false);
          expect(stringify(list.asReader().get(0)), `${name} <- ${source}`).toBe(expected);
          expect(() => list.adopt(0, orphan)).toThrow(CapnpError);
        }
      }
    });
  }

  test("a rejected List(Int32) orphan leaves a List(Text) element readable", () => {
    const b = new MessageBuilder();
    const { builder: list } = newDynamicListOrphan(b, textList, 1);
    list.set(0, "keep");
    const orphan = sources["List(Int32)"]!(b);
    expect(() => list.adopt(0, orphan)).toThrow("Value type mismatch.");
    expect(list.asReader().get(0).asText()).toBe("keep");
    const nested = newDynamicListOrphan(b, ListSchema.of(i32List.asType()), 1).builder;
    nested.adopt(0, orphan);
    expect(stringify(nested.asReader().get(0))).toBe("[5, -6]");
  });

  test("a pointer orphan from another message stays alive", () => {
    const b = new MessageBuilder();
    const other = new MessageBuilder();
    const { builder: list } = newDynamicListOrphan(b, textList, 1);
    const orphan = sources.text!(other);
    expect(() => list.adopt(0, orphan)).toThrow("orphan from a different MessageBuilder");
    expect(orphan.isAlive).toBe(true);
    expect(orphan.getReader().asText()).toBe("hi");
  });

  test("a struct orphan from another message is copied into the element", () => {
    const b = new MessageBuilder();
    const { builder: list } = newDynamicListOrphan(b, ListSchema.of(tag.asType()), 1);
    const orphan = sources.Tag!(new MessageBuilder());
    list.adopt(0, orphan);
    expect(orphan.isAlive).toBe(false);
    expect(stringify(list.asReader().get(0))).toBe('(key = "k", code = 3)');
  });
});

describe("DynamicStruct.Builder.adopt", () => {
  const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
  const sinkSchema = loader.resolveStruct("KitchenSink");
  const tag = loader.resolveStruct("Tag");

  test("a scalar field keeps an orphan of the wrong type", () => {
    const b = new MessageBuilder();
    const sink = DynamicStruct.initRoot(b, sinkSchema);
    const { builder: texts } = newDynamicListOrphan(b, ListSchema.of(Type.TEXT), 1);
    texts.set(0, "hi");
    const orphan = texts.disown(0);
    expect(() => sink.adopt("i32", orphan)).toThrow(CapnpError);
    expect(orphan.isAlive).toBe(true);
    expect(orphan.getReader().asText()).toBe("hi");
    sink.adopt("title", orphan);
    expect(sink.asReader().get("title").asText()).toBe("hi");
  });

  test("an integer orphan sets an enum field, as in capnp", () => {
    const b = new MessageBuilder();
    const sink = DynamicStruct.initRoot(b, sinkSchema);
    const { builder: ints } = newDynamicListOrphan(b, ListSchema.of(Type.INT32), 1);
    ints.set(0, 2);
    sink.adopt("priority", ints.disown(0));
    expect(stringify(sink.asReader().get("priority"))).toBe("high");
  });

  test("a pointer orphan from another message stays alive", () => {
    const b = new MessageBuilder();
    const sink = DynamicStruct.initRoot(b, sinkSchema);
    const { orphan, builder } = newDynamicStructOrphan(new MessageBuilder(), tag);
    builder.set("key", "far");
    expect(() => sink.adopt("defaultTag", orphan)).toThrow(
      "orphan from a different MessageBuilder",
    );
    expect(orphan.isAlive).toBe(true);
    expect(stringify(orphan.getReader())).toBe('(key = "far", code = -42)');
  });
});

describe("opening a struct or capability pointer as a list for writing", () => {
  // Expected text and verdicts from C++ 1.6.1 DynamicStruct::Builder::get,
  // DynamicList::Builder::operator[] and the disown of each on the same
  // shapes, near and behind a far pointer. C++ disown opens a list for
  // writing first. In every case C++ throws and leaves the message bytes
  // unchanged.
  const loader = SchemaLoader.fromCgr(readGolden("dynamic-kitchen.cgr.bin"));
  const sinkSchema = loader.resolveStruct("KitchenSink");
  const tagSchema = loader.resolveStruct("Tag");
  const listErr = (wireKind: number) =>
    `expected ref->kind() == WirePointer::LIST [${wireKind} == 1]; Schema mismatch: Called getWritableListPointer() but existing pointer is not a list.`;
  const structListErr = (wireKind: number) =>
    `expected oldRef->kind() == WirePointer::LIST [${wireKind} == 1]; Schema mismatch: Called getList{Field,Element}() but existing pointer is not a list.`;

  type Shape = "struct" | "cap" | "far-struct";
  const shapes: [Shape, number][] = [
    ["struct", WireKind.Struct],
    ["cap", WireKind.Cap],
    ["far-struct", WireKind.Struct],
  ];

  function newBuilder(shape: Shape): MessageBuilder {
    return shape === "far-struct"
      ? new MessageBuilder({ firstWords: 2, fixedSegmentGrowth: true })
      : new MessageBuilder();
  }

  /** Put a struct or capability pointer in `slot`. */
  function fillSlot(b: MessageBuilder, slot: ReturnType<MessageBuilder["rootSlot"]>, shape: Shape): void {
    if (shape === "cap") {
      b.storeW(slot.seg, slot.word, wpMakeCap(0));
      return;
    }
    const s = b.initStructAt(slot, 1, 1);
    s.setU8(0, 77);
    s.setText(0, "inner");
    if (shape === "far-struct") expect(wpKind(b.loadW(slot.seg, slot.word))).toBe(WireKind.Far);
  }

  test("struct fields of list type throw and keep the pointer", () => {
    for (const [shape, wireKind] of shapes) {
      for (const [name, expected] of [
        ["voids", listErr(wireKind)],
        ["flags", listErr(wireKind)],
        ["defaultNums", listErr(wireKind)],
        ["matrix", listErr(wireKind)],
        ["tags", structListErr(wireKind)],
      ] as const) {
        for (const disown of [false, true]) {
          const b = newBuilder(shape);
          const root = b.initRoot(sinkSchema.dataWordCount, sinkSchema.pointerCount);
          const field = sinkSchema.getFieldByName(name);
          fillSlot(b, root.slot(field.offset), shape);
          const before = b.toFlat();
          const dyn = new DynamicStruct.Builder(sinkSchema, root);
          expect(() => (disown ? dyn.disown(name) : dyn.get(name))).toThrow(expected);
          expect(b.toFlat()).toEqual(before);
        }
      }
    }
  });

  test("List(List(T)) elements throw and keep the pointer", () => {
    for (const [shape, wireKind] of shapes) {
      for (const [inner, expected] of [
        [ListSchema.of(Type.VOID), listErr(wireKind)],
        [ListSchema.of(Type.UINT8), listErr(wireKind)],
        [ListSchema.of(Type.BOOL), listErr(wireKind)],
        [ListSchema.of(tagSchema.asType()), structListErr(wireKind)],
      ] as const) {
        for (const disown of [false, true]) {
          const b = newBuilder(shape);
          const root = b.initRoot(0, 1);
          fillSlot(b, root.initPointerList(0, 1), shape);
          const before = b.toFlat();
          const outer = DynamicListBuilder.fromResolvedOrphan(
            b,
            ListSchema.of(inner.asType()),
            b.resolveSlot(root.slot(0)),
          );
          expect(() => (disown ? outer.disown(0) : outer.get(0))).toThrow(expected);
          expect(b.toFlat()).toEqual(before);
        }
      }
    }
  });

  test("a List(List(Int32)) field element throws through the struct field", () => {
    for (const [shape, wireKind] of shapes) {
      const b = newBuilder(shape);
      const root = b.initRoot(sinkSchema.dataWordCount, sinkSchema.pointerCount);
      const field = sinkSchema.getFieldByName("matrix");
      fillSlot(b, root.initPointerList(field.offset, 1), shape);
      const before = b.toFlat();
      const matrix = new DynamicStruct.Builder(sinkSchema, root).get("matrix").asList();
      expect(() => matrix.get(0)).toThrow(listErr(wireKind));
      expect(b.toFlat()).toEqual(before);
    }
  });

  test("fromResolvedOrphan refuses a struct or capability pointer", () => {
    for (const [shape, wireKind] of shapes) {
      const b = newBuilder(shape);
      const root = b.initRoot(0, 1);
      const slot = root.slot(0);
      fillSlot(b, slot, shape);
      const before = b.toFlat();
      expect(() =>
        DynamicListBuilder.fromResolvedOrphan(b, ListSchema.of(tagSchema.asType()), b.resolveSlot(slot)),
      ).toThrow(structListErr(wireKind));
      expect(b.toFlat()).toEqual(before);
    }
  });

  test("disown opens a list field for writing first", () => {
    // C++ 1.6.1 DynamicStruct::Builder::disown on KitchenSink: an older
    // List(Tag) of 1-word data-only structs is upgraded before it is
    // disowned, and a null field with a default disowns the default.
    const b = new MessageBuilder();
    const root = b.initRoot(sinkSchema.dataWordCount, sinkSchema.pointerCount);
    const slot = root.slot(sinkSchema.getFieldByName("tags").offset);
    const old = b.allocWords(3);
    b.writeListPtr(slot.seg, slot.word, old.seg, old.word, ElemSize.Composite, 2);
    b.storeW(old.seg, old.word, wpMakeStruct(2, 1, 0));
    b.segBytes(old.seg)[(old.word + 1) * 8] = 42;
    b.segBytes(old.seg)[(old.word + 2) * 8] = 43;
    const dyn = new DynamicStruct.Builder(sinkSchema, root);
    const tags = dyn.disown("tags");
    expect(stringify(tags.getReader())).toBe("[(code = -4), (code = -3)]");
    expect(Buffer.from(b.toFlat()).toString("hex")).toBe(
      [
        "00000000210000000000000009000f000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        "000000000000000000000000000000000000000000000000000000000000000000000000000000000800000001000100",
        "2a0000000000000000000000000000002b000000000000000000000000000000",
      ].join(""),
    );

    const fresh = new DynamicStruct.Builder(
      sinkSchema,
      new MessageBuilder().initRoot(sinkSchema.dataWordCount, sinkSchema.pointerCount),
    );
    expect(stringify(fresh.disown("defaultNums").getReader())).toBe("[10, -20, 30]");
  });
});
