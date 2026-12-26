import { describe, expect, test } from "bun:test";
import {
  Message,
  MessageBuilder,
  SchemaLoader,
  TypeKind,
  initDynamicRoot,
  prettyPrint,
  stringify,
  type StructBuilder,
} from "../src/index.ts";

const NODE_DW = 6;
const NODE_PW = 6;
const FIELD_DW = 3;
const FIELD_PW = 4;
const TYPE_DW = 3;
const TYPE_PW = 1;
const VALUE_DW = 2;
const VALUE_PW = 1;

function structWithU32(fieldName: string): ReturnType<SchemaLoader["loadNode"]> {
  const builder = new MessageBuilder();
  const node = builder.initRoot(NODE_DW, NODE_PW);
  node.setU64(0, 0x9e01n);
  node.setText(0, "nl.capnp:Box");
  node.setU16(12, 1);
  node.setU16(14, 1);
  const field = node.initList(3, 1, FIELD_DW, FIELD_PW);
  writeU32(field, fieldName, 0, 0);
  const loader = new SchemaLoader();
  return loader.loadNode(Message.fromFlat(builder.toFlat()).root());
}

function writeU32(field: StructBuilder, name: string, codeOrder: number, ordinal: number): void {
  field.setText(0, name);
  field.setU16(0, codeOrder);
  field.setU16(10, 1);
  field.setU16(12, ordinal);
  field.setU16(8, 0);
  field.setU32(4, 0);
  const type = field.initStruct(2, TYPE_DW, TYPE_PW);
  type.setU16(0, TypeKind.UInt32);
  const value = field.initStruct(3, VALUE_DW, VALUE_PW);
  value.setU16(0, TypeKind.UInt32);
}

function printed(fieldName: string): { flat: string; pretty: string } {
  const schema = structWithU32(fieldName).asStruct();
  const builder = new MessageBuilder();
  const root = initDynamicRoot(builder, schema);
  root.set(fieldName, 1);
  const reader = root.asReader();
  return { flat: stringify(reader), pretty: prettyPrint(reader) };
}

describe("pretty text and a newline in a field name", () => {
  test("an ASCII newline still forces the broken form", () => {
    const got = printed("a\n");
    expect(got.flat).toBe("(a\n = 1)");
    expect(got.pretty).toBe("( a\n = 1 )");
  });

  test("a newline after a non-ASCII name is not inline", () => {
    const got = printed("é\n");
    expect(got.flat).toBe("(é\n = 1)");
    expect(got.pretty).toBe("( é\n = 1 )");
  });

  test("a newline after an ASCII prefix and a non-ASCII name is not inline", () => {
    const got = printed("aéb\n");
    expect(got.flat).toBe("(aéb\n = 1)");
    expect(got.pretty).toBe("( aéb\n = 1 )");
  });

  test("a non-ASCII name with no newline stays on one line", () => {
    const got = printed("éx");
    expect(got.flat).toBe("(éx = 1)");
    expect(got.pretty).toBe("(éx = 1)");
  });
});
