import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Message, MessageBuilder } from "@haozeke/capnp";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const plugin = join(repo, "packages/codegen/bin/capnpc-ts.mjs");
const out = mkdtempSync(join(tmpdir(), "capnp-note-"));
const compiled = spawnSync(
  "capnp",
  ["compile", `--src-prefix=${here}`, `-o${plugin}`, join(here, "note.capnp")],
  { cwd: out, encoding: "utf8" },
);
if (compiled.status !== 0) {
  process.stderr.write(compiled.stderr || compiled.stdout || "capnp compile failed\n");
  process.exit(compiled.status ?? 1);
}

const mod = await import(pathToFileURL(join(out, "note.ts")).href);
const builder = new MessageBuilder();
const note = builder.initRoot(mod.NOTE_DWORDS, mod.NOTE_PWORDS);
mod.Note_setId(note, 7);
mod.Note_setTitle(note, "Hello");
mod.Note_setBody(note, "A short note.");
const again = Message.fromFlat(builder.toFlat()).root();
const id = mod.Note_getId(again);
const title = mod.Note_getTitle(again);
const body = mod.Note_getBody(again);
if (id !== 7 || title !== "Hello" || body !== "A short note.") {
  throw new Error(`round trip ${id} ${title} ${body}`);
}
console.log(`${id} ${title} ${body}`);
