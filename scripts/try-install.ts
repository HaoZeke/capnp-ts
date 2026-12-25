/**
 * Run the install commands of README.md in empty projects and use what they
 * installed.
 *
 *   bun scripts/try-install.ts [FOLDER]
 *
 * The commands name the files of a release. With a folder, the tarballs in it
 * take their place, so the packages can be tried before their release exists.
 *
 * npm, node, bun and capnp have to be on PATH.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "packages/runtime/package.json"), "utf8")) as {
  version: string;
};

const readme = readFileSync(join(root, "README.md"), "utf8");
const published = /^### In a project\n([\s\S]*?)^##/m.exec(readme)?.[1];
if (published === undefined) throw new Error("README.md has no section 'In a project'");
const folder = process.argv[2];
const section =
  folder === undefined
    ? published
    : published.replace(/https:\/\/\S+\/([^\s/"]+\.tgz)/g, (_, name: string) => `file:${join(resolve(folder), name)}`);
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
import { pack, unpack } from "@haozeke/capnp/packed";
import { Vat } from "@haozeke/capnp-rpc";
import { emitFromAst } from "@haozeke/capnpc-ts";

const builder = new MessageBuilder();
builder.initRoot(0, 1).setText(0, "It works");
const message = Message.fromFlat(unpack(pack(builder.toFlat())));
console.log(message.root().getText(0), typeof Vat, typeof emitFromAst);
`;

/** The folder of a program, for a PATH without the other runtime. */
function home(program: string): string {
  const path = Bun.which(program);
  if (path === null) throw new Error(`${program} is not on PATH`);
  return dirname(path);
}

/** Let the Cap'n Proto compiler find the plugin in the project. */
function compile(project: string, runtime: string, manager: string): void {
  const manifest = join(project, "package.json");
  const schema = join(root, "schema");
  const codegen = `capnp compile --src-prefix=${schema} -ots ${join(schema, "addressbook.capnp")}`;
  const { scripts, ...rest } = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: Record<string, string> };
  writeFileSync(manifest, JSON.stringify({ ...rest, scripts: { ...scripts, codegen } }));
  const path = [home(runtime), home("capnp"), "/usr/bin", "/bin"].join(":");
  run(project, ["env", `PATH=${path}`, manager, "run", "codegen"]);
  if (statSync(join(project, "addressbook.ts")).size === 0) throw new Error("capnpc-ts wrote an empty module");
}

function tryProject(manifest: string, install: string[][], runtime: string, runner: string, manager: string): void {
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
    compile(project, runtime, manager);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

for (const address of new Set(section.match(/https:\/\/\S+\.tgz/g))) await waitFor(address);

tryProject("{}\n", commands("npm"), "node", "npx", "npm");

const overrides = blocks.find(({ language }) => language === "json");
if (overrides === undefined) throw new Error("README.md has no package.json for Bun in 'In a project'");
tryProject(overrides.text, commands("bun"), "bun", "bunx", "bun");
