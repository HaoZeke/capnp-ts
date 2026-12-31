/**
 * A List(Text) builder over a list of structs whose pointer 0 is Text.
 *
 * Cap'n Proto 1.6.1 fixed ListBuilder::getPointerElement so that a builder
 * and the reader made from it with asReader() both skip each element's data
 * section once. The hex below is the output of pointer-list-builder-oracle.c++
 * built against 1.6.1. The CI test job installs that release before bun test,
 * so a missing CLI fails this file.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DynamicStruct, Message, MessageBuilder, SchemaLoader } from "../src/index.ts";

const capnpProbe = spawnSync("capnp", ["--version"], { encoding: "utf8" });
if (capnpProbe.status !== 0) {
  throw new Error("pointer-list-builder: no capnp CLI on PATH");
}

/** New { items = [(name = "a", id = 1), (name = "bb", id = 2)] } */
const SRC =
  "0000000009000000000000000000010001000000270000000800000001000100010000000000000009000000120000000200000000000000050000001a00000061000000000000006262000000000000";
/** A fresh Old root set from the List(Text) reader keeps the struct list. */
const COPY = SRC;
/** The builder after names.set(1, "zz"). */
const SET =
  "000000000a000000000000000000010001000000270000000800000001000100010000000000000009000000120000000200000000000000090000001a000000610000000000000000000000000000007a7a000000000000";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

function oldSchema() {
  const cgr = spawnSync("capnp", ["compile", "-o-", "pointer-list-builder.capnp"], {
    cwd: join(import.meta.dir),
  });
  expect(cgr.status).toBe(0);
  return SchemaLoader.fromCgr(new Uint8Array(cgr.stdout)).resolveStruct("Old");
}

describe("List(Text) builder over a struct list matches capnp 1.6.1", () => {
  test("reads, copies and sets through the builder and its reader", () => {
    const Old = oldSchema();
    const b = new MessageBuilder();
    const src = Message.fromFlat(new Uint8Array(Buffer.from(SRC, "hex")));
    const names = DynamicStruct.upgradeRoot(b, src, Old).get("names").asList();
    const reader = names.asReader();
    expect(reader.size()).toBe(2);
    expect([reader.get(0).asText(), reader.get(1).asText()]).toEqual(["a", "bb"]);
    expect(names.get(0).asText()).toBe("a");

    const copy = new MessageBuilder();
    DynamicStruct.initRoot(copy, Old).set("names", reader);
    expect(hex(copy.toFlat())).toBe(COPY);

    names.set(1, "zz");
    expect(hex(b.toFlat())).toBe(SET);
    expect(names.asReader().get(1).asText()).toBe("zz");
  });
});
