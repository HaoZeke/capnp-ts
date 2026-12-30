/**
 * A release writes one version into many files, and the checks of a tag
 * compare them. A place that the bump leaves out would only show once the tag
 * is pushed. This test bumps a copy of those files and runs the check on it.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const copy = mkdtempSync(join(tmpdir(), "capnp-ts-bump-"));
afterAll(() => rmSync(copy, { recursive: true, force: true }));

const files = [
  "scripts/bump-version.sh",
  "scripts/check-release-version.sh",
  "scripts/extract-changelog.sh",
  "package.json",
  "packages/runtime/package.json",
  "packages/codegen/package.json",
  "packages/rpc/package.json",
  "packages/runtime/src/cli.ts",
  "examples/guide/package.json",
  "examples/pi-admit-harness/package.json",
  "bun.lock",
  "pixi.toml",
  "docs/source/conf.py",
  "CITATION.cff",
  "codemeta.json",
  "towncrier.toml",
  "docs/source/llms.txt",
  "docs/orgmode/citing.org",
  "docs/orgmode/getting-started.org",
  "docs/orgmode/index.org",
  "docs/orgmode/rpc.org",
  "packages/runtime/README.md",
  "packages/codegen/README.md",
  "packages/rpc/README.md",
  "README.md",
  "CHANGELOG.md",
];

function script(name: string, ...args: string[]) {
  return spawnSync("bash", [join(copy, "scripts", name), ...args], {
    cwd: copy,
    encoding: "utf8",
    // The check takes the tag from these when a workflow runs for one.
    env: { ...process.env, GITHUB_REF: "", GITHUB_REF_NAME: "", GITHUB_REF_TYPE: "" },
  });
}

test("the version bump writes every place that the version check reads", () => {
  for (const file of files) {
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    copyFileSync(join(root, file), join(copy, file));
  }

  const bumped = script("bump-version.sh", "98.7.6");
  expect(bumped.stderr).toBe("");
  expect(bumped.status).toBe(0);

  // towncrier writes this section when a release is made.
  const changelog = join(copy, "CHANGELOG.md");
  const section = "\n## [98.7.6] - 2026-01-01\n\n### Fixed\n\n- An entry.\n";
  writeFileSync(changelog, readFileSync(changelog, "utf8").replace("\n## [", () => `${section}\n## [`));

  const checked = script("check-release-version.sh");
  expect(checked.stderr).toBe("");
  expect(checked.stdout).toContain("release-version ok: 98.7.6");

  const readme = join(copy, "README.md");
  const text = readFileSync(readme, "utf8");
  expect(text).toContain("**Status:** `98.7.6`.");
  writeFileSync(readme, text.replace("**Status:** `98.7.6`", "**Status:** `1.2.3`"));
  const stale = script("check-release-version.sh");
  expect(stale.status).not.toBe(0);
  expect(stale.stderr).toContain("README.md: status '1.2.3' disagrees with '98.7.6'");

  // The address of a tarball names the version twice.
  const address = "releases/download/v98.7.6/haozeke-capnp-98.7.6.tgz";
  expect(text).toContain(address);
  writeFileSync(readme, text.replace(address, "releases/download/v1.2.3/haozeke-capnp-98.7.6.tgz"));
  const moved = script("check-release-version.sh");
  expect(moved.status).not.toBe(0);
  expect(moved.stderr).toContain("README.md: address 'releases/download/v1.2.3/' disagrees with '98.7.6'");
});
