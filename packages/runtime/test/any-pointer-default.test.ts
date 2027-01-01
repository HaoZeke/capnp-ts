/**
 * Hand-made struct nodes with a default of the AnyPointer kind, which
 * `capnp compile` refuses to write. On an AnyPointer field the loader accepts
 * it and `DynamicStructReader.get` and `DynamicStructBuilder.get` ignore it;
 * on a field of another pointer type the loader rejects the node.
 *
 * golden/any-pointer-default-161.txt is the output of
 * any-pointer-default-oracle.c++ linked against Cap'n Proto C++ 1.6.1.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DynamicStructReader,
  Message,
  MessageBuilder,
  SchemaLoader,
  type DynamicValueReader,
  initDynamicRoot,
} from "../src/index.ts";

const lines = readFileSync(join(import.meta.dir, "golden", "any-pointer-default-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0);

const summary = (v: DynamicValueReader) => (v.asAnyPointer().isNull ? "null" : "set");

function run(): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const cols = line.split("\t");
    if (cols[0] !== "NODE") continue;
    const name = cols[1]!;
    const node = Message.fromFlat(new Uint8Array(Buffer.from(cols[2]!, "hex"))).root();
    out.push(line);
    const loader = new SchemaLoader();
    let schema;
    try {
      schema = loader.loadNode(node).asStruct();
    } catch (e) {
      out.push(`LOAD\t${name}\t${(e as Error).message}`);
      continue;
    }
    out.push(`LOAD\t${name}\tok`);
    const builder = new MessageBuilder();
    const root = initDynamicRoot(builder, schema);
    const reader = new DynamicStructReader(schema, Message.fromFlat(builder.toFlat()).root());
    out.push(`RESULT\treader\t${summary(reader.get("f"))}`);
    out.push(`RESULT\tbuilder\t${summary(root.get("f").asReader())}`);
  }
  return out;
}

describe("a default of the AnyPointer kind like C++ 1.6.1", () => {
  test("an AnyPointer field ignores it and other pointer fields reject it at load", () => {
    expect(run()).toEqual(lines);
  });
});
