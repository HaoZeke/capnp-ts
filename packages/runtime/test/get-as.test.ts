/**
 * The target of the AnyPointer field `a` of `Holder` (pointer-kinds.capnp)
 * read as each pointer type, with `Message.onRecoverable` set ("rec") and
 * without it ("strict").
 *
 * golden/get-as-161.txt is the output of get-as-oracle.c++ linked against
 * Cap'n Proto C++ 1.6.1, where the read is `AnyPointer::Reader::getAs<T>()`.
 * A SETUP line gives the segment in hex.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CapnpError, Message } from "../src/index.ts";

const golden = join(import.meta.dir, "golden");
const setups = new Map<string, Uint8Array>();
const expected: string[] = [];
for (const line of readFileSync(join(golden, "get-as-161.txt"), "utf8").split("\n")) {
  if (line.length === 0) continue;
  const cols = line.split("\t");
  if (cols[0] === "SETUP") setups.set(cols[1]!, new Uint8Array(Buffer.from(cols[2]!, "hex")));
  else expected.push(cols.slice(1).join("\t"));
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const describeError = (s: string) => s.replaceAll("\0", "\\0");

describe("an AnyPointer target read like C++ 1.6.1 AnyPointer::Reader::getAs", () => {
  test("Ptr.asText reads a resolved AnyPointer like getAs<Text>", () => {
    // `getAnyPointer` checks the bounds of the far-oob target before `asText` sees it.
    const rows = expected.filter((line) => {
      const [kase, , target] = line.split("\t");
      return target === "Text" && kase !== "far-oob";
    });
    expect(rows.length).toBe(18);
    const got = rows.map((line) => {
      const [kase, mode] = line.split("\t");
      const msg = Message.fromSegments([setups.get(kase!)!]);
      const recs: string[] = [];
      if (mode === "rec") {
        msg.onRecoverable = (e) => recs.push(`REC\t${describeError(e.description)} @ ${e.location}`);
      }
      let out: string;
      try {
        out = `OK\ttext(${hex(Buffer.from(msg.root().getAnyPointer(6).asText()))})`;
      } catch (e) {
        expect(e).toBeInstanceOf(CapnpError);
        out = `ERR\t${describeError((e as Error).message)}`;
      }
      return [`${kase}\t${mode}\tText\t${out}`, ...recs].join("\t");
    });
    expect(got.filter((line, i) => line !== rows[i])).toEqual([]);
  });
});
