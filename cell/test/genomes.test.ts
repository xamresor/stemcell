// This machine's own workers: `<instance>/genome/`, outside the engine's tree.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OrganismRegistry, cellRootOf, findCells, linkEngine } from "../src/genomes.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const manifest = (name: string, consumes: string[], produces: string[]): string => `name = "${name}"
domain = "demo"
workflow = "${name}"
cell_contract_version = 1
consumes = ${JSON.stringify(consumes)}
produces = ${JSON.stringify(produces)}
concurrency = 1
queue_limit = 20
needs = ["delivery", "journal", "clock"]
effects = []

[[steps]]
name = "work"
executor = "code"
module = "steps/work.ts"
`;

function worker(genome: string, name: string, consumes: string[], produces: string[], step?: string): string {
  const dir = join(genome, name);
  mkdirSync(join(dir, "steps"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "cell.toml"), manifest(name, consumes, produces));
  writeFileSync(join(dir, "config.json"), '{ "enabled": true }');
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, private: true, type: "module" }));
  writeFileSync(
    join(dir, "steps", "work.ts"),
    step ?? `import type { StepContext, StepResult } from "@stem-cell/cell";
export default async function work(ctx: StepContext): Promise<StepResult> {
  return { output: { upper: String(ctx.input.text ?? ctx.input.upper ?? "").toUpperCase() } };
}
`,
  );
  // imports the engine by VALUE: that is what does not resolve outside the checkout without a link
  writeFileSync(
    join(dir, "test", `${name}.test.ts`),
    `import { test } from "node:test";
import assert from "node:assert/strict";
import { loadManifest } from "@stem-cell/cell";
import work from "../steps/work.js";
test("works", async () => {
  assert.equal(loadManifest("cell.toml").name, ${JSON.stringify(name)});
  assert.deepEqual((await work({ input: { text: "hi" } } as never)).output, { upper: "HI" });
});
`,
  );
  return dir;
}

function dirs(): { org: string; inst: string; done: () => void } {
  const base = mkdtempSync(join(tmpdir(), "genomes-"));
  const org = join(base, "engine");
  const inst = join(base, "machine");
  for (const d of [join(org, "genome"), join(org, "registry"), join(org, "cell"), join(org, "medium"), join(inst, "genome")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(org, "registry", "cells.toml"), '[[cell]]\nname = "shipped"\ndomain = "demo"\nworkflow = "shipped"\nconsumes = ["t.a"]\nproduces = ["t.b"]\ncell_contract_version = 1\n');
  worker(join(org, "genome"), "shipped", ["t.a"], ["t.b"]);
  return { org, inst, done: () => rmSync(base, { recursive: true, force: true }) };
}

function cli(inst: string, ...args: string[]): { code: number | null; out: string } {
  const { NODE_TEST_CONTEXT: _c, ...env } = process.env;
  const r = spawnSync(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, encoding: "utf8", env: { ...env, STEM_CELL_INSTANCE: inst } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("both folders are found, and each worker knows which one it came from", () => {
  const f = dirs();
  worker(join(f.inst, "genome"), "mine", ["t.b"], []);
  const { cells, broken } = findCells(f.org, f.inst);
  assert.deepEqual(cells.map((c) => [c.name, c.own]), [["mine", true], ["shipped", false]]);
  assert.deepEqual(broken, []);
  assert.equal(cellRootOf(f.org, f.inst, "mine"), join(f.inst, "genome", "mine"));
  assert.equal(cellRootOf(f.org, f.inst, "shipped"), join(f.org, "genome", "shipped"));
  f.done();
});

test("a checkout used as its own instance has one folder, not every worker twice", () => {
  const f = dirs();
  assert.deepEqual(findCells(f.org, f.org), { cells: [{ name: "shipped", root: join(f.org, "genome", "shipped"), own: false }], broken: [] });
  f.done();
});

test("a shipped name is not overridden: the shipped worker stays and the other is reported", () => {
  const f = dirs();
  worker(join(f.inst, "genome"), "shipped", ["t.other"], []);
  const { cells, broken } = findCells(f.org, f.inst);
  assert.deepEqual(cells.map((c) => c.root), [join(f.org, "genome", "shipped")]);
  assert.match(broken[0]!.problem, /ships a worker named "shipped"/);
  assert.equal(cellRootOf(f.org, f.inst, "shipped"), join(f.org, "genome", "shipped"));
  assert.deepEqual(new OrganismRegistry(join(f.org, "registry", "cells.toml"), f.org, f.inst).consumersOf("t.other"), []);
  f.done();
});

test("one manifest that does not parse, or lies about its name, stops only that worker", () => {
  const f = dirs();
  worker(join(f.inst, "genome"), "good", ["t.b"], []);
  writeFileSync(join(worker(join(f.inst, "genome"), "bad", [], []), "cell.toml"), "this is not toml");
  writeFileSync(join(worker(join(f.inst, "genome"), "liar", [], []), "cell.toml"), manifest("other", [], []));
  const { cells, broken } = findCells(f.org, f.inst);
  assert.deepEqual(cells.map((c) => c.name), ["good", "shipped"]);
  assert.deepEqual(broken.map((b) => b.name), ["bad", "liar"]);
  f.done();
});

test("the routing table takes own workers from their manifests, and sees a new one without a restart", () => {
  const f = dirs();
  const r = new OrganismRegistry(join(f.org, "registry", "cells.toml"), f.org, f.inst);
  assert.deepEqual(r.consumersOf("t.b"), []);
  const dir = worker(join(f.inst, "genome"), "mine", ["t.b"], []);
  r.refresh();
  assert.deepEqual(r.consumersOf("t.b").map((c) => c.name), ["mine"]);
  assert.equal(r.get("mine")!.origin, "forged-local");
  writeFileSync(join(dir, "cell.toml"), manifest("mine", ["t.c"], []));
  utimesSync(join(dir, "cell.toml"), new Date(), new Date(Date.now() + 5000));
  r.refresh();
  assert.deepEqual(r.consumersOf("t.b"), []);
  f.done();
});

test("the engine link follows an upgrade and never replaces a real install", () => {
  const f = dirs();
  linkEngine(f.org, f.inst);
  const at = (p: string): string => join(f.inst, "genome", "node_modules", "@stem-cell", p);
  assert.equal(readlinkSync(at("cell")), join(f.org, "cell"));
  assert.equal(readFileSync(join(f.inst, "genome", "node_modules", ".gitignore"), "utf8"), "*\n");
  rmSync(at("cell"));
  symlinkSync("/old/release/cell", at("cell"));
  rmSync(at("medium"));
  mkdirSync(at("medium"));
  linkEngine(f.org, f.inst);
  assert.equal(readlinkSync(at("cell")), join(f.org, "cell"));
  assert.ok(lstatSync(at("medium")).isDirectory());
  linkEngine(f.org, f.org);
  assert.ok(!existsSync(join(f.org, "genome", "node_modules")));
  f.done();
});

test("end to end: two own workers pass a message, check is green, and the engine's tree is untouched", () => {
  const inst = mkdtempSync(join(tmpdir(), "own-e2e-"));
  const genome = join(inst, "genome");
  worker(genome, "own-ping", ["task.own.ping"], ["task.own.pong"]);
  worker(genome, "own-log", ["task.own.pong"], []);
  const git = (): string => spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout;
  const before = git();

  const check = cli(inst, "check");
  assert.equal(check.code, 0, check.out);
  const health = cli(inst, "health", "own-ping", "own-log");
  assert.equal(health.code, 0, health.out);
  assert.match(health.out, /2 worker\(s\) of this machine/);
  const ran = cli(inst, "run", "own-ping", "--json", '{"text":"hi"}');
  assert.equal(ran.code, 0, ran.out);
  const pumped = cli(inst, "pump", "own-log");
  assert.match(pumped.out, /own-log: ok/);
  assert.equal(git(), before);

  const typo = cli(inst, "pump", "own-lgo");
  assert.equal(typo.code, 1);
  assert.match(typo.out, /no such worker: own-lgo/);
  rmSync(inst, { recursive: true, force: true });
});

test("check is red for a wrong type, code outside steps/, and a missing test", () => {
  const inst = mkdtempSync(join(tmpdir(), "own-red-"));
  const genome = join(inst, "genome");
  worker(genome, "bad-type", [], [], 'import type { StepResult } from "@stem-cell/cell";\nexport default async function work(): Promise<StepResult> {\n  const n: number = "x";\n  return { output: { upper: "HI", n } };\n}\n');
  writeFileSync(join(worker(genome, "machinery", [], []), "run.ts"), "export {};\n");
  rmSync(join(worker(genome, "untested", [], []), "test"), { recursive: true });
  const r = cli(inst, "check");
  assert.equal(r.code, 1);
  assert.match(r.out, /❌ bad-type\n {4}✗ types:[\s\S]*TS2322/);
  assert.match(r.out, /❌ machinery\n {4}✗ run\.ts/);
  assert.match(r.out, /❌ untested\n {4}✗ no tests/);
  rmSync(inst, { recursive: true, force: true });
});

test("health is red when an own worker takes a shipped name, so an upgrade that brings a clash is not switched to", () => {
  const inst = mkdtempSync(join(tmpdir(), "own-clash-"));
  worker(join(inst, "genome"), "crm-view", [], []);
  const r = cli(inst, "health", "crm-view");
  assert.equal(r.code, 1);
  assert.match(r.out, /ships a worker named "crm-view"/);
  assert.equal(realpathSync(cellRootOf(ROOT, inst, "crm-view")), join(realpathSync(ROOT), "genome", "crm-view"));
  rmSync(inst, { recursive: true, force: true });
});
