/**
 * SchemaLoader loads against Cap'n Proto C++ 1.6.1 `SchemaLoader::load`:
 * reloading a struct whose field has a `which` past group.
 *
 * golden/schema-loader-load-161.tsv is the output of
 * schema-loader-load-oracle.c++ linked against capnp 1.6.1, for the requests
 * in golden/schema-loader-load-cases.tsv.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Message, PtrKind, SchemaLoader } from "../src/index.ts";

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

describe("SchemaLoader loads like C++ 1.6.1", () => {
  test("each request sequence gives the C++ status and loaded set", () => {
    const cases = rows("schema-loader-load-cases.tsv");
    const expected = rows("schema-loader-load-161.tsv");
    expect(cases.length).toBe(6);
    const got = cases.map(run);
    expect(got.filter((line, i) => line !== expected[i])).toEqual([]);
  });
});
