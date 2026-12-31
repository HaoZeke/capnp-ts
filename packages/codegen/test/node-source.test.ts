/**
 * Node runs a .ts file by removing its types. It refuses syntax it would have
 * to translate, such as a parameter property, and a type that is imported
 * without `type` fails when the module is linked. These tests start Node on
 * the sources of the packages and on modules the plugin writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { emitSourceString, walkCgr } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");

/** Node removes types without a flag from 22.18 and 23.6 on. */
function removesTypes(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major > 23;
}

const node = spawnSync("node", ["--version"], { encoding: "utf8" });
const usable = node.status === 0 && removesTypes(node.stdout.trim());
// A missing or older Node skips the tests on a developer's machine only.
const run = test.skipIf(!usable && process.env.CI === undefined);

// Under the repository, so a module the plugin writes imports "@haozeke/capnp" by package name.
mkdirSync(join(root, ".tmp-codegen-tests"), { recursive: true });
const scratch = mkdtempSync(join(root, ".tmp-codegen-tests", "capnp-ts-node-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Import `file` in Node and return the sorted names of what it exports. */
function exportsInNode(file: string): string[] {
  const script = `
    const module = await import(${JSON.stringify(pathToFileURL(file).href)});
    process.stdout.write(JSON.stringify(Object.keys(module).sort()));
  `;
  const ran = spawnSync("node", ["--input-type=module", "--eval", script], {
    cwd: root,
    encoding: "utf8",
  });
  expect(ran.stderr).not.toContain("SyntaxError");
  expect(ran.status).toBe(0);
  return JSON.parse(ran.stdout) as string[];
}

describe("Node runs the sources without a build", () => {
  run("the runtime", async () => {
    const names = exportsInNode(join(root, "packages/runtime/src/index.ts"));
    const built = await import("../../runtime/src/index.ts");
    expect(names).toEqual(Object.keys(built).sort());
  });

  run("the plugin", () => {
    const names = exportsInNode(join(root, "packages/codegen/src/index.ts"));
    expect(names).toContain("emitFromAst");
  });

  run("the RPC vat", () => {
    const names = exportsInNode(join(root, "packages/rpc/src/index.ts"));
    expect(names).toContain("RpcConnection");
  });
});

describe("Node runs the modules the plugin writes", () => {
  run.each(["addressbook", "adder", "stream"])("%s", async (name) => {
    const cgr = new Uint8Array(readFileSync(join(here, "fixtures", `${name}.cgr.bin`)));
    const file = join(scratch, `${name}.ts`);
    writeFileSync(file, emitSourceString(await walkCgr(cgr)));
    expect(exportsInNode(file)).toContain("__capnpcTsMeta");
  });

  run("a client sends on the connection it was given", async () => {
    const cgr = new Uint8Array(readFileSync(join(here, "fixtures", "adder.cgr.bin")));
    const file = join(scratch, "adder-client.ts");
    writeFileSync(file, emitSourceString(await walkCgr(cgr)));
    const script = `
      const { AdderClient, ADDER_INTERFACE_ID } = await import(${JSON.stringify(pathToFileURL(file).href)});
      const calls = [];
      const client = new AdderClient({ sendCall: (...args) => calls.push(args) }, 7);
      client.add();
      const [cap, iface, method, fill, dwords, pwords] = calls[0];
      process.stdout.write(
        JSON.stringify([cap, iface === ADDER_INTERFACE_ID, method, fill ?? null, dwords, pwords]),
      );
    `;
    const ran = spawnSync("node", ["--input-type=module", "--eval", script], { encoding: "utf8" });
    expect(ran.stderr).not.toContain("Error");
    expect(JSON.parse(ran.stdout)).toEqual([7, true, 0, null, 2, 0]);
  });
});
