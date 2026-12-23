/**
 * Run the install commands of README.md in empty projects and use what they
 * installed. The commands name the files of a release, so that release has to
 * exist: the release workflow runs this after it published one.
 *
 *   bun scripts/try-install.ts
 *
 * npm, node and bun have to be on PATH.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "packages/runtime/package.json"), "utf8")) as {
  version: string;
};

const readme = readFileSync(join(root, "README.md"), "utf8");
const section = /^### In a project\n([\s\S]*?)^##/m.exec(readme)?.[1];
if (section === undefined) throw new Error("README.md has no section 'In a project'");
const blocks = Array.from(section.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm), (match) => ({
  language: match[1] ?? "",
  text: match[2] ?? "",
}));

/** The commands that start with `program`, as lists of words. */
function commands(program: string): string[][] {
  const lines = blocks.filter(({ language }) => language === "console").flatMap(({ text }) => text.split("\n"));
  const found = lines.filter((line) => line.startsWith(`$ ${program} `)).map((line) => line.slice(2).split(" "));
  if (found.length === 0) throw new Error(`README.md has no ${program} command in 'In a project'`);
  return found;
}

function run(cwd: string, command: string[]): string {
  console.log(`$ ${command.join(" ")}`);
  const [program = "", ...args] = command;
  const { status, stdout, error } = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (error) throw error;
  console.log(stdout);
  if (status !== 0) throw new Error(`${command.join(" ")} ended with ${status}`);
  return stdout;
}

/** The files of a new release can take a moment to appear. */
async function waitFor(address: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(address);
    await response.arrayBuffer();
    if (response.ok) return;
    if (attempt === 6) throw new Error(`${address} answers ${response.status}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

const use = `import { Message, MessageBuilder } from "@haozeke/capnp";
import { Vat } from "@haozeke/capnp-rpc";
import { emitFromAst } from "@haozeke/capnpc-ts";

const builder = new MessageBuilder();
builder.initRoot(0, 1).setText(0, "It works");
console.log(Message.fromFlat(builder.toFlat()).root().getText(0), typeof Vat, typeof emitFromAst);
`;

function tryProject(manifest: string, install: string[][], runtime: string, runner: string): void {
  const project = mkdtempSync(join(tmpdir(), `capnp-ts-install-${runtime}-`));
  try {
    writeFileSync(join(project, "package.json"), manifest);
    writeFileSync(join(project, "use.mjs"), use);
    for (const command of install) run(project, command);
    const results: [string[], string][] = [
      [[runtime, "use.mjs"], "It works function function"],
      [[runner, "--no-install", "capnp-ts", "--version"], `capnp-ts ${version}`],
      [[runner, "--no-install", "capnpc-ts", "--version"], `capnpc-ts ${version}`],
    ];
    for (const [command, expected] of results) {
      const got = run(project, command).trim();
      if (got !== expected) throw new Error(`${command.join(" ")} printed '${got}', expected '${expected}'`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

for (const address of new Set(section.match(/https:\/\/\S+\.tgz/g))) await waitFor(address);

tryProject("{}\n", commands("npm"), "node", "npx");

const overrides = blocks.find(({ language }) => language === "json");
if (overrides === undefined) throw new Error("README.md has no package.json for Bun in 'In a project'");
tryProject(overrides.text, commands("bun"), "bun", "bunx");
