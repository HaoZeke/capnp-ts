import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { version } = JSON.parse(readFileSync(join(root, "packages/runtime/package.json"), "utf8")) as {
  version: string;
};
const hasCapnp = spawnSync("capnp", ["--version"]).status === 0;

const samples = [
  "struct.ts",
  "list.ts",
  "text-data.ts",
  "defaults.ts",
  "segments.ts",
  "packed.ts",
  "dynamic.ts",
  "union.ts",
  "rpc.ts",
];

for (const sample of samples) {
  test(`guide sample ${sample}`, () => {
    const ran = spawnSync(process.execPath, [join(root, "examples/guide", sample)], {
      cwd: root,
      encoding: "utf8",
    });
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
  });
}

test.skipIf(!hasCapnp)("guide sample roundtrip.ts", () => {
  const ran = spawnSync(process.execPath, [join(root, "examples/guide/roundtrip.ts")], {
    cwd: root,
    encoding: "utf8",
  });
  expect(ran.status).toBe(0);
  expect(ran.stdout).toContain("7 Hello A short note.");
});

test("guide pages include the sample sources", () => {
  const docs = [
    "docs/orgmode/getting-started.org",
    "docs/orgmode/usage.org",
  ]
    .map((path) => readFileSync(join(root, path), "utf8"))
    .join("\n");
  for (const sample of [...samples, "roundtrip.ts", "note.capnp"]) {
    const src = readFileSync(join(root, "examples/guide", sample), "utf8").trim();
    expect(docs.includes(src)).toBe(true);
  }
});

test("API reference lists every public export", () => {
  const ran = spawnSync(process.execPath, [join(root, "scripts/api-reference.ts"), "--check"], {
    cwd: root,
    encoding: "utf8",
  });
  expect(ran.stdout + ran.stderr).toContain("ok ");
  expect(ran.status).toBe(0);
});

const farLevel = "A far hop stays at the current level.";
const landedStruct = "The struct reached after the far pointer costs one level.";
const defaultArm = "A default arm such as unemployed is that field.";
const unknownDisc = "An unknown discriminant returns null.";

test("guide pages keep the nesting and which claims", () => {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const reference = read("docs/orgmode/reference.org");
  const parity = read("docs/orgmode/parity.org");
  const usage = read("docs/orgmode/usage.org");
  const readme = read("README.md");
  const security = read("SECURITY.md");
  const generator = read("scripts/api-reference.ts");
  const contributing = read("docs/orgmode/contributing.org");
  for (const text of [reference, parity, usage, readme, security, generator]) {
    expect(text).toContain(farLevel);
    expect(text).toContain(landedStruct);
  }
  for (const text of [reference, parity, usage, generator]) {
    expect(text).toContain(defaultArm);
    expect(text).toContain(unknownDisc);
  }
  expect(reference).toContain("A word-budget breach gives =TRAVERSAL=.");
  expect(reference).toContain("A nesting breach gives =DEPTH=.");
  expect(reference).toContain("=loadU32= of an empty buffer at offset 0 returns 0.");
  expect(reference).toContain("=unpack= of 512 zero-length segments returns 2056 bytes.");
  expect(reference).toContain("The first uint32 of that buffer is 511.");
  expect(reference).toContain("Unknown fields are ignored.");
  expect(parity).toContain("| Packed encoding | partial |");
  expect(parity).toContain("too many segments");
  expect(parity).toContain("The frame stays 16024 bytes and 1 segment under =pack= with =compactFramed=, which differs.");
  expect(parity).toContain("| Struct layout and scalar fields | supported |");
  expect(reference).toContain("Data setters write only inside the struct data section.");
  expect(parity).toContain("Data setters write only inside the struct data section.");
  const enums = parity.split("\n").find((line) => line.startsWith("| Enums |"));
  expect(enums).toContain("packages/runtime/test/dynamic.test.ts");
  expect(enums).toContain("emit-addressbook.test.ts");
  const annotations = parity.split("\n").find((line) => line.startsWith("| Annotations |"));
  expect(annotations).toContain("packages/runtime/test/json.test.ts");
  expect(annotations).toContain("annotation-targets.test.ts");
  expect(reference.includes(" aliases ")).toBe(false);
  expect(readme.includes("accumulate")).toBe(false);
  expect(parity).toContain("Unknown fields are ignored.");
  const watched = [reference, parity, usage, readme, security, generator].join("\n");
  expect(watched.includes("Each far hop uses the next level")).toBe(false);
  expect(watched.includes("Far hops and struct or list reads spend a level")).toBe(false);
  expect(watched.includes("accumulate depth")).toBe(false);
  expect(watched.includes("when the discriminant is unset")).toBe(false);
  expect(watched.includes("Unknown fields are kept")).toBe(false);
  expect(watched.includes("host range error")).toBe(false);
  expect(watched.includes("first word is 511 or greater")).toBe(false);
  expect(watched.includes("The same breach can use code")).toBe(false);
  expect(watched.includes("when the input format does not match")).toBe(false);
  expect(reference).toContain("An input that cannot be the requested format returns status 1.");
  expect(reference).toContain("=convertStream= throws =ImplausibleInputError=");
  expect(reference).toContain("The stderr line is =capnp-ts: Premature EOF=.");
  expect(usage).toContain("=setBool= takes a bit offset.");
  expect(usage.includes("Scalar setters take a byte offset")).toBe(false);
  expect(reference.includes("__@")).toBe(false);
  expect(reference).toContain("[Symbol.dispose]");
  expect(reference).toContain("[Symbol.iterator]");
  expect(reference).toContain("stays 16024 bytes and 1 segment");
  expect(reference).toContain("writes 16040 bytes and 2 segments");
  expect(parity).toContain("writes 16040 bytes and 2 segments");
  expect(readme).toContain("writes 16040 bytes and 2 segments");
  expect(reference.includes("which is what =capnp convert binary:packed= does")).toBe(false);
  expect(readme.includes("which is what `capnp convert binary:packed` does")).toBe(false);
  const architecture = read("docs/orgmode/architecture.org");
  expect(architecture).toContain("packs to 20 bytes in chunks");
  expect(architecture).toContain("One write of that frame is 18 bytes.");
  expect(architecture).toContain("packs to 25 bytes in chunks");
  expect(architecture).toContain("One write of that frame is 23 bytes.");
  expect(architecture.includes("on the bytes it is given")).toBe(false);
  expect(architecture.includes("byte-identity with")).toBe(false);
  expect(parity).toContain("One =PackedOutputStream= write of that frame is 18 bytes.");
  for (const dead of [
    "UseAliasDefinedOutsideCurrentScope",
    "NoTypeReduction",
    'types: ["bun"]',
    'return "index.ts"',
    '!== "prototype"',
    'child.getName().startsWith("__")',
    "[Symbol.$1]",
    "\\r\\n",
  ]) {
    expect(generator.includes(dead)).toBe(false);
  }
  expect(contributing).toContain("The CI workflow builds a pycapnp 2.2.4 virtualenv.");
  expect(contributing).toContain("The version bump builds the changelog.");
  expect(contributing).toContain("The release workflow builds the tree and typechecks it.");
  expect(contributing.includes("It builds")).toBe(false);
  expect(readme).toContain(`**Status:** \`${version}\`.`);
});

test("api reference check names a missing dist declaration", () => {
  const decl = join(root, "packages/runtime/dist/index.d.ts");
  const page = join(root, "docs/orgmode/reference.org");
  const held = readFileSync(decl);
  const before = readFileSync(page);
  try {
    rmSync(decl);
    const ran = spawnSync(process.execPath, [join(root, "scripts/api-reference.ts"), "--check"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("missing packages/runtime/dist/index.d.ts");
    expect(readFileSync(page)).toEqual(before);
  } finally {
    writeFileSync(decl, held);
  }
});

test("docs workflow builds before the reference check", () => {
  const workflow = readFileSync(join(root, ".github/workflows/docs.yml"), "utf8");
  const buildAt = workflow.indexOf("run: bun run build");
  const docsAt = workflow.indexOf("run: pixi run -e docs docs");
  expect(buildAt).toBeGreaterThan(-1);
  expect(docsAt).toBeGreaterThan(buildAt);
});

test("version check covers the guide package", () => {
  const script = readFileSync(join(root, "scripts/check-release-version.sh"), "utf8");
  expect(script).toContain('check_json_version "examples/guide/package.json"');
  expect(script).toContain('check_lock_workspace "examples/guide"');
  const ran = spawnSync("bash", [join(root, "scripts/check-release-version.sh")], {
    cwd: root,
    encoding: "utf8",
  });
  expect(ran.status).toBe(0);
  expect(ran.stdout).toContain("release-version ok:");

  const guidePkg = join(root, "examples/guide/package.json");
  const original = readFileSync(guidePkg, "utf8");
  writeFileSync(guidePkg, original.replace(`"version": "${version}"`, '"version": "9.9.9"'));
  try {
    const bumped = spawnSync("bash", [join(root, "scripts/check-release-version.sh")], {
      cwd: root,
      encoding: "utf8",
    });
    expect(bumped.status).not.toBe(0);
  } finally {
    writeFileSync(guidePkg, original);
  }
});
