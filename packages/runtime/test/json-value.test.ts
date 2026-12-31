/**
 * json.capnp `Value` fields through `JsonCodec.handleByAnnotation`, against
 * Cap'n Proto C++ 1.6.1.
 *
 * Each row of golden/json-value-161.txt is one JsonCodec encode or decode
 * that json-value-oracle.c++ ran on a type of json-value.capnp:
 *
 *   g++ -std=c++17 -O1 json-value-oracle.c++ -I/opt/capnp/1.6.1/include \
 *     -L/opt/capnp/1.6.1/lib -Wl,-rpath,/opt/capnp/1.6.1/lib \
 *     -lcapnp-json -lcapnpc -lcapnp -lkj -pthread -o json-value-oracle
 *   ./json-value-oracle json-value.capnp /opt/capnp/1.6.1/include > golden/json-value-161.txt
 *   capnp compile -o- json-value.capnp > golden/json-value.cgr.bin
 *
 * Encode rows compare the JSON bytes, decode rows the canonical bytes of the
 * decoded message. Round trip rows (`rt`) encode every Value member in each
 * Value position of Holder, decode the JSON again and compare the canonical
 * bytes. C++ canonicalizes the builder, which has no nesting limit,
 * so the decoded message is read back with a limit past the deepest row. An
 * error row matches when capnp-ts throws; for a damaged Value message
 * (`encbin`) the message must also be the C++ description.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DynamicStruct,
  JsonCodec,
  Message,
  MessageBuilder,
  SchemaLoader,
  canonicalize,
  type StructSchema,
} from "../src/index.ts";
import { convertStream } from "../src/cli.ts";

const golden = join(dirname(fileURLToPath(import.meta.url)), "golden");
const loader = SchemaLoader.fromCgr(new Uint8Array(readFileSync(join(golden, "json-value.cgr.bin"))));
const holder = loader.resolveStruct("Holder");
const valueSchema = holder.getFieldByName("value").getType().asStruct();

function schemaNamed(name: string): StructSchema {
  return name === "Value" ? valueSchema : loader.resolveStruct(name);
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const BUILDER_DEPTH = { depthLimit: 1000 };

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface Row {
  op: string;
  type: string;
  pretty: boolean;
  input: Uint8Array;
  result: string;
}

const rows: Row[] = readFileSync(join(golden, "json-value-161.txt"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0)
  .map((line) => {
    const [op, type, pretty, input, result] = line.split("\t");
    return { op: op!, type: type!, pretty: pretty === "1", input: fromHex(input!), result: result! };
  });

function run(row: Row): string {
  const codec = new JsonCodec({ prettyPrint: row.pretty });
  switch (row.op) {
    case "enc":
    case "encplain":
    case "encbin": {
      const schema = schemaNamed(row.type);
      if (row.op !== "encplain") codec.handleByAnnotation(schema);
      const root = DynamicStruct.fromMessage(Message.fromFlat(row.input), schema);
      return toHex(codec.encodeBytes(root));
    }
    case "encfield": {
      codec.handleByAnnotation(holder);
      const field = holder.getFieldByName(row.type);
      const root = DynamicStruct.fromMessage(Message.fromFlat(row.input), holder);
      return toHex(codec.encodeBytes(root.get(field), field.getType()));
    }
    case "dec":
    case "decplain": {
      const schema = schemaNamed(row.type);
      if (row.op !== "decplain") codec.handleByAnnotation(schema);
      const builder = new MessageBuilder();
      codec.decodeStruct(row.input, DynamicStruct.initRoot(builder, schema));
      return toHex(canonicalize(Message.fromFlat(builder.toFlat()), BUILDER_DEPTH));
    }
    case "rt": {
      codec.handleByAnnotation(holder);
      const root = DynamicStruct.fromMessage(Message.fromFlat(row.input), holder);
      const json = codec.encodeBytes(root);
      const decoder = new JsonCodec();
      decoder.handleByAnnotation(holder);
      const builder = new MessageBuilder();
      decoder.decodeStruct(json, DynamicStruct.initRoot(builder, holder));
      return toHex(canonicalize(Message.fromFlat(builder.toFlat()), BUILDER_DEPTH));
    }
    case "decfield": {
      codec.handleByAnnotation(holder);
      const field = holder.getFieldByName(row.type);
      const builder = new MessageBuilder();
      const root = DynamicStruct.initRoot(builder, holder);
      root.set(field, codec.decodeValue(codec.decodeRaw(row.input), field.getType()));
      return toHex(canonicalize(Message.fromFlat(builder.toFlat()), BUILDER_DEPTH));
    }
  }
  throw new Error(`unknown op ${row.op}`);
}

/**
 * golden/upstream-json holds json-test.capnp, annotated.json and
 * annotated-json.binary from the Cap'n Proto 1.6.1 sources (MIT License),
 * which capnp-test.sh converts each way with `capnp convert`.
 * json-test.cgr.bin is `capnp compile -o- json-test.capnp`.
 */
describe("upstream annotated.json", () => {
  const dir = join(golden, "upstream-json");
  const read = (name: string) => new Uint8Array(readFileSync(join(dir, name)));
  const schema = SchemaLoader.fromCgr(read("json-test.cgr.bin")).resolveStruct(
    "TestJsonAnnotations",
  );

  test("json to binary", () => {
    expect(toHex(convertStream(read("annotated.json"), "json", "binary", schema))).toBe(
      toHex(read("annotated-json.binary")),
    );
  });

  test("binary to json", () => {
    expect(toHex(convertStream(read("annotated-json.binary"), "binary", "json", schema))).toBe(
      toHex(read("annotated.json")),
    );
  });
});

describe("json.capnp Value against C++ 1.6.1 JsonCodec", () => {
  test("golden has every row", () => {
    expect(rows.length).toBe(232);
  });

  for (const [i, row] of rows.entries()) {
    test(`${i}: ${row.op} ${row.type}${row.pretty ? " pretty" : ""}`, () => {
      if (row.result.startsWith("error ")) {
        if (row.op === "encbin") {
          expect(() => run(row)).toThrow(row.result.slice(6));
        } else {
          expect(() => run(row)).toThrow();
        }
      } else {
        expect(run(row)).toBe(row.result.slice(3));
      }
    });
  }
});
