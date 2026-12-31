/**
 * Generated signed getters sign-extend the unsigned wire read.
 * The bytes come from `capnp encode` on Cap'n Proto 1.4.0.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Message } from "../../runtime/src/index.ts";
import { walkCgr } from "../src/cgr-walk.ts";
import { emitModuleSource } from "../src/emit.ts";

function capnp140(): boolean {
  const r = spawnSync("capnp", ["--version"], { encoding: "utf8" });
  return r.status === 0 && `${r.stdout ?? ""}\n${r.stderr ?? ""}`.includes("1.4.0");
}

const SCHEMA = `@0x8a7b6c5d4e3f2099;
struct Root {
  i8 @0 :Int8;
  i16 @1 :Int16;
  i32 @2 :Int32;
  i64 @3 :Int64;
}
`;

const TEXT = "(i8 = -5, i16 = -300, i32 = -70000, i64 = -9007199254740993)";

type Gen = {
  Root_getI8(ptr: unknown): number;
  Root_getI16(ptr: unknown): number;
  Root_getI32(ptr: unknown): number;
  Root_getI64(ptr: unknown): bigint;
};

describe.skipIf(!capnp140())("generated signed getters", () => {
  test("sign-extend Cap'n Proto 1.4.0 wire values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capnp-signed-"));
    const schema = join(dir, "signed.capnp");
    writeFileSync(schema, SCHEMA);
    const compiled = spawnSync("capnp", ["compile", "-o-", schema]);
    expect(compiled.status).toBe(0);
    const ast = await walkCgr(new Uint8Array(compiled.stdout as Uint8Array));
    const file = ast.requestedFiles[0];
    const src = emitModuleSource(ast, file?.filename ?? schema, file?.id);
    const out = join(dir, "gen.ts");
    writeFileSync(out, src);
    const gen = (await import(out)) as Gen;

    const encoded = spawnSync("capnp", ["encode", schema, "Root"], { input: TEXT });
    expect(encoded.status).toBe(0);
    const decoded = spawnSync("capnp", ["decode", schema, "Root"], {
      input: encoded.stdout,
      encoding: "utf8",
    });
    expect(decoded.status).toBe(0);
    expect(decoded.stdout).toContain("i8 = -5");
    expect(decoded.stdout).toContain("i16 = -300");
    expect(decoded.stdout).toContain("i32 = -70000");
    expect(decoded.stdout).toContain("i64 = -9007199254740993");

    const root = Message.fromFlat(new Uint8Array(encoded.stdout as Uint8Array)).root();
    expect(gen.Root_getI8(root)).toBe(-5);
    expect(gen.Root_getI16(root)).toBe(-300);
    expect(gen.Root_getI32(root)).toBe(-70000);
    expect(gen.Root_getI64(root)).toBe(-9007199254740993n);
  });
});
