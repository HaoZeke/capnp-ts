/**
 * Compares MessageBuilder with the builder of c-capnproto, live.
 *
 *   bun interop/c_twin.ts <c_twin> [--random N] [--seed S] [--write]
 *
 * <c_twin> is interop/c_twin.c, as interop/run_c_twin.sh builds it. It makes
 * the same calls as MessageBuilder for the named messages of
 * interop/c_twin_cases.ts and for N random ones, from seed S on.
 *
 * In one segment the framed, the packed and the canonical bytes have to be
 * equal. In small segments the two put the landing pads of far pointers in
 * different places. There the canonical bytes have to be equal, and they have
 * to be those of the message in one segment. Each side also reads what the
 * other one wrote.
 *
 * interop/golden/c_twin.txt has to hold what C writes for the named messages.
 * --write puts it there.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  isCanonical,
  messageFromRawSegment,
  pack,
  unpack,
} from "../packages/runtime/src/index.ts";
import {
  RANDOM_MESSAGE_WORDS,
  Twin,
  buildRandom,
  formatGolden,
  fromHex,
  namedCases,
  parseForms,
  readFrame,
  toHex,
  type Forms,
} from "./c_twin_cases.ts";

const GOLDEN = new URL("golden/c_twin.txt", import.meta.url);
const SMALL_SEGMENTS = [1, 2, 3, 4, 8];
const SHOWN_DIFFERENCES = 5;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    random: { type: "string", default: "200" },
    seed: { type: "string", default: "1" },
    write: { type: "boolean", default: false },
  },
});
const [program] = positionals;
const randomMessages = Number(options.random);
const firstSeed = Number(options.seed);
if (!program || !Number.isInteger(randomMessages) || !Number.isInteger(firstSeed)) {
  throw new Error("usage: c_twin.ts <c_twin> [--random N] [--seed S] [--write]");
}

interface Sample {
  readonly name: string;
  /** Words of a segment, or 0 for the default. */
  readonly words: number;
  readonly twin: Twin;
  readonly forms: Forms;
}

/** The same calls for every size of a segment. The first size holds all of the message. */
function samplesOf(name: string, build: (twin: Twin) => void, sizes: readonly number[]): Sample[] {
  return sizes.map((words) => {
    const twin = new Twin(words);
    build(twin);
    return { name, words, twin, forms: twin.forms() };
  });
}

const cases = Object.entries(namedCases).map(([name, build]) =>
  samplesOf(name, build, [0, ...SMALL_SEGMENTS]),
);
for (let seed = firstSeed; seed < firstSeed + randomMessages; seed++) {
  const sizes = [RANDOM_MESSAGE_WORDS, 1 + (seed % 16)];
  cases.push(samplesOf(`seed-${seed}`, (twin) => buildRandom(twin, seed), sizes));
}
const samples = cases.flat();

/** Gives the C program one input for each sample and returns its lines. */
function ask(what: string, inputs: readonly string[]): string[] {
  const run = spawnSync(program!, { input: inputs.join(""), encoding: "utf8", maxBuffer: 2 ** 30 });
  if (run.error) throw run.error;
  const lines = run.stdout.split("\n").slice(0, -1);
  if (run.status !== 0 || lines.length !== inputs.length) {
    const at = samples[lines.length];
    throw new Error(
      `C did not ${what} ${at?.name}, segments of ${at?.words} words\n${run.stderr}` +
        inputs[lines.length],
    );
  }
  return lines;
}

const theirs = ask("build", samples.map(({ twin }) => twin.script)).map(parseForms);
// What C reads from our bytes, framed and packed, and from its own.
const fromFramed = ask("read the framed bytes of", samples.map(({ forms }) => `r ${forms.framed}\n`));
const fromPacked = ask("read the packed bytes of", samples.map(({ forms }) => `u ${forms.packed}\n`));
const fromTheirs = ask("read its own bytes of", theirs.map(({ framed }) => `r ${framed}\n`));

const differences: string[] = [];
let index = 0;
let inOneSegment = 0;
for (const [whole, ...parts] of cases) {
  const content = readFrame(whole!.forms.framed);
  for (const sample of [whole!, ...parts]) {
    const { name, words, twin, forms } = sample;
    const c = theirs[index]!;
    const same = (what: string, here: string, there: string): void => {
      if (here === there) return;
      differences.push(
        `${name}, segments of ${words} words: ${what}\n  here ${here}\n  C    ${there}\n${twin.script}`,
      );
    };
    if (sample === whole) same("number of segments", String(twin.builder.segmentCount), "1");
    if (twin.builder.segmentCount === 1) {
      inOneSegment++;
      same("framed bytes", forms.framed, c.framed);
      same("packed bytes", forms.packed, c.packed);
    }
    same("canonical bytes", forms.canonical, c.canonical);
    same("canonical bytes of the message in one segment", whole!.forms.canonical, c.canonical);
    same("packed form of the bytes from C", toHex(pack(fromHex(c.framed))), c.packed);
    same("unpacked form of the bytes from C", toHex(unpack(fromHex(c.packed))), c.framed);
    same("content of the bytes from C", readFrame(c.framed), content);
    same("content of our framed bytes", content, fromFramed[index]!);
    same("content of our packed bytes", content, fromPacked[index]!);
    same("content of its own bytes", content, fromTheirs[index]!);
    if (!isCanonical(messageFromRawSegment(fromHex(c.canonical)))) {
      differences.push(`${name}: isCanonical is false for ${c.canonical}`);
    }
    index++;
  }
}

const named = new Map<string, Forms>();
for (const [at, { name, words }] of samples.entries()) {
  if (words === 0) named.set(name, theirs[at]!);
}
const golden = formatGolden(named);
if (options.write) writeFileSync(GOLDEN, golden);
const stored = existsSync(GOLDEN) ? readFileSync(GOLDEN, "utf8") : "";
if (stored !== golden) {
  console.error(`interop/golden/c_twin.txt does not hold what C writes:\n${golden}`);
}
for (const difference of differences.slice(0, SHOWN_DIFFERENCES)) console.error(difference);
if (differences.length > 0) console.error(`${differences.length} differences from c-capnproto`);
if (stored !== golden || differences.length > 0) process.exit(1);

console.log(
  `${inOneSegment} messages in one segment have the same bytes from MessageBuilder and from ` +
    `c-capnproto. ${samples.length - inOneSegment} in several segments have the same canonical bytes. ` +
    "Each side reads all of them alike.",
);
