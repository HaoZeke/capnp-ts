/**
 * SchemaLoader loads against Cap'n Proto C++ 1.6.1 `SchemaLoader::load`:
 * reloading a struct whose field has a `which` past group, a streaming
 * method that loads the built-in StreamResult node, and a node list encoded
 * as a list of 8, 16 or 32 bit values, whose elements read as one-word nodes.
 *
 * golden/schema-loader-load-161.tsv is the output of
 * schema-loader-load-oracle.c++ linked against capnp 1.6.1, for the requests
 * in golden/schema-loader-load-cases.tsv.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Message, MessageBuilder, PtrKind, SchemaLoader, canonicalize, deepCopyPtr } from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const rows = (name: string) =>
  readFileSync(join(golden, name), "utf8")
    .split("\n")
    .filter((line) => line.length > 0);

function run(line: string): string {
  const [key, ...requests] = line.split("\t");
  const loader = new SchemaLoader();
  let row = key!;
  let note = "";
  for (const request of requests) {
    let n = 0;
    try {
      const root = Message.fromFlat(new Uint8Array(Buffer.from(request, "hex"))).root("struct");
      const nodes = root.getP(0, "list");
      if (nodes.kind === PtrKind.List) {
        for (let i = 0; i < nodes.listLen(); i++) {
          loader.loadNode(nodes.listGetStruct(i));
          n++;
        }
      }
      row += `\tok n=${n}`;
    } catch (e) {
      row += `\terr@${n}`;
      if (!note) note = (e as Error).message;
    }
  }
  const ids = loader.allNodes().map((s) => {
    const p = s.getProto();
    let id = `${p.getU64(0).toString(16)}:${p.getU16(12)}`;
    if (p.getU16(12) === 1) id += `:${p.getU16(14)}/${p.getU16(24)}`;
    return id;
  });
  ids.sort();
  return `${row}\t{${ids.join(",")}}\t${note}`;
}

// canonicalize(Schema::from<capnp::StreamResult>().getProto()) in C++ 1.6.1.
const STREAM_RESULT_CANONICAL =
  "00000000040002006eb1c077339a5f991300000001000000f8f39313a966c3860000070000000000050000000201000011000000070000006361706e702f73747265616d2e6361706e703a53747265616d526573756c74000000000000000000";

describe("SchemaLoader loads like C++ 1.6.1", () => {
  test("each request sequence gives the C++ status and loaded set", () => {
    const cases = rows("schema-loader-load-cases.tsv");
    const expected = rows("schema-loader-load-161.tsv");
    expect(cases.length).toBe(13);
    const got = cases.map(run);
    expect(got.filter((line, i) => line !== expected[i])).toEqual([]);
  });

  test("the StreamResult node a streaming method loads is the C++ built-in node", () => {
    const line = rows("schema-loader-load-cases.tsv").find((l) => l.startsWith("stream-result\t"))!;
    const loader = new SchemaLoader();
    const root = Message.fromFlat(new Uint8Array(Buffer.from(line.split("\t")[1]!, "hex"))).root("struct");
    const nodes = root.getP(0, "list");
    for (let i = 0; i < nodes.listLen(); i++) loader.loadNode(nodes.listGetStruct(i));
    const stream = loader.get(0x995f9a3377c0b16en);
    expect(stream.displayName).toBe("capnp/stream.capnp:StreamResult");
    const b = new MessageBuilder();
    deepCopyPtr(stream.getProto(), b, b.rootSlot());
    const canonical = canonicalize(Message.fromFlat(b.toFlat()));
    expect(Buffer.from(canonical).toString("hex")).toBe(STREAM_RESULT_CANONICAL);
  });
});
