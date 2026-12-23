// `npm run check`: everything that has to be green before a change is called done.
//
// The parts do not depend on each other, so they run side by side, a few at a time; one after another they
// took over two minutes, and a check that is slow is a check people skip. Every part runs even when another
// is red: the answer is the whole list of what is broken, not the first item of it.
import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");
const bin = (name: string): string => join(ROOT, "node_modules", ".bin", name);

interface Part {
  name: string;
  command: string[];
}

interface Outcome {
  name: string;
  ok: boolean;
  seconds: number;
  output: string;
}

/** Not the whole machine: the tests start processes of their own, and somebody is working on this computer, but for CI. */
const AT_ONCE = Math.max(1, Math.min(4, Math.floor(availableParallelism() / (process.env.CI ? 2 : 3))));

const types = (name: string, project: string): Part => ({ name: `types ${name}`, command: [bin("tsc"), "--noEmit", "-p", project] });

function tests(name: string, ...patterns: string[]): Part {
  const files = globSync(patterns, { cwd: ROOT }).sort();
  // `--test` with no files looks for some by itself, and a typo in a pattern would read as a green suite
  if (!files.length) throw new Error(`no test files match ${patterns.join(", ")}`);
  return { name: `tests ${name}`, command: [bin("tsx"), "--test", `--test-concurrency=${AT_ONCE}`, "--test-reporter=dot", ...files] };
}

const PARTS: Part[] = [
  tests("cell", "cell/test/*.test.ts"),
  tests("genome", "genome/*/test/*.test.{ts,mjs}"),
  { name: "lint", command: [bin("eslint"), "."] },
  types("genome", "tsconfig.genome.json"),
  types("scripts", "tsconfig.scripts.json"),
  types("cell", "cell"),
  types("medium", "medium"),
  tests("medium", "medium/test/*.test.ts"),
  tests("scripts", "scripts/test/*.test.ts"),
  tests("examples", "examples/*/test/*.test.ts"),
  { name: "layers", command: [bin("tsx"), "scripts/lint-layers.ts"] },
  { name: "catalog", command: [bin("tsx"), "scripts/gen-catalog.ts", "--check"] },
];

function run(part: Part): Promise<Outcome> {
  const started = Date.now();
  return new Promise((done) => {
    const [command, ...args] = part.command;
    const child = spawn(command!, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => chunks.push(c));
    const finish = (ok: boolean, extra = ""): void =>
      done({ name: part.name, ok, seconds: (Date.now() - started) / 1000, output: Buffer.concat(chunks).toString("utf8") + extra });
    child.on("error", (e) => finish(false, e.message));
    child.on("close", (code) => finish(code === 0));
  });
}

const { positionals: only } = parseArgs({ allowPositionals: true });
const chosen = only.length ? PARTS.filter((p) => only.some((word) => p.name.includes(word))) : PARTS;
if (!chosen.length) throw new Error(`no part is called ${only.join(" ")} — there are: ${PARTS.map((p) => p.name).join(", ")}`);

const queue = [...chosen];
const red: Outcome[] = [];
async function lane(): Promise<void> {
  for (let part = queue.shift(); part; part = queue.shift()) {
    const outcome = await run(part);
    console.log(`${outcome.ok ? "✅" : "❌"} ${outcome.name.padEnd(16)} ${outcome.seconds.toFixed(1)}s`);
    if (!outcome.ok) red.push(outcome);
  }
}
await Promise.all(Array.from({ length: AT_ONCE }, lane));

for (const r of red) console.log(`\n── ${r.name} ──\n${r.output.trim()}`);
console.log(red.length ? `\n❌ ${red.length} of ${chosen.length} red: ${red.map((r) => r.name).join(", ")}` : `\n✅ all ${chosen.length} green`);
process.exitCode = red.length ? 1 : 0;
