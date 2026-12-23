// `stem-cell check [worker...]` — the repository's `npm run check`, for the workers of THIS machine.
//
// `npm run check` walks the engine's tree and must not know about anybody's private workers. Those live in
// `<instance>/genome/`, and without a check of their own they would be the one layer nobody tests.
// Five questions: does the manifest parse, is there code outside steps/, does every server have to prove who it is, do
// the types hold, do the tests pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { codeOutsideSteps, findCells, isModulePackage, linkEngine, ownGenomeDir, trustsAnybody, type FoundCell } from "../cell/src/genomes.js";

function run(bin: string, args: string[], cwd: string): { ok: boolean; output: string } {
  // NODE_TEST_CONTEXT leaking into a nested runner makes a red test exit 0 (see genome/cell-smith/steps/verify.ts)
  const { NODE_TEST_CONTEXT: _ctx, NODE_OPTIONS: _opts, ...env } = process.env;
  const r = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 10 * 60_000, env });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
}

const tail = (s: string): string => s.trim().split("\n").slice(-25).map((l) => `      ${l}`).join("\n");

/**
 * What the compiler says about each worker, from ONE run over all of them: starting it costs seconds and
 * reading one more worker costs almost nothing. Its lines are handed out by the folder they name. A line that
 * names no worker is about the ground they all stand on, so every one of them gets it: red, never lost.
 */
function typeProblems(tsc: string, root: string, cells: FoundCell[]): Map<string, string> {
  const said = new Map<string, string>();
  if (!cells.length) return said;
  const tmp = mkdtempSync(join(tmpdir(), "stem-cell-check-"));
  try {
    writeFileSync(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        extends: join(root, "tsconfig.base.json"),
        compilerOptions: { typeRoots: [join(root, "node_modules", "@types")] },
        include: cells.flatMap((c) => [`${c.root}/steps/**/*.ts`, `${c.root}/test/**/*.ts`]),
      }),
    );
    const t = run(tsc, ["--noEmit", "--pretty", "false", "-p", tmp], tmp);
    // TS18003 = no TypeScript at all, which is legal: a worker may be declarations only, or python
    if (t.ok || t.output.includes("TS18003")) return said;
    const owners = cells.map((c) => ({ name: c.name, dirs: [c.root, realpathSync(c.root)] }));
    const lines = new Map<string, string[]>(cells.map((c) => [c.name, []]));
    let current = cells.map((c) => c.name);
    for (const line of t.output.trim().split("\n")) {
      // an indented line explains the one above it and goes where that one went
      if (!/^\s/.test(line)) {
        const file = resolve(tmp, line.split("(")[0]!);
        const owner = owners.find((o) => o.dirs.some((d) => file.startsWith(`${d}/`)));
        current = owner ? [owner.name] : cells.map((c) => c.name);
      }
      for (const name of current) lines.get(name)!.push(line);
    }
    for (const [name, own] of lines) if (own.length) said.set(name, own.join("\n"));
    return said;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function testProblem(tsx: string, cell: FoundCell): string | undefined {
  const dir = join(cell.root, "test");
  const tests = existsSync(dir) ? readdirSync(dir).filter((f) => /\.test\.(ts|mjs|js)$/.test(f)) : [];
  if (!tests.length) return "no tests in test/ — a worker is born with them";
  const t = run(tsx, ["--test", ...tests.map((f) => join("test", f))], cell.root);
  return t.ok ? undefined : `tests:\n${tail(t.output)}`;
}

export function checkOwn(root: string, instance: string, only: string[]): number {
  const dir = ownGenomeDir(instance);
  const found = findCells(root, instance);
  const own = found.cells.filter((c) => c.own);
  const known = [...own, ...found.broken].map((c) => c.name);
  const unknown = only.filter((n) => !known.includes(n));
  if (unknown.length) throw new Error(`no such worker in ${dir}: ${unknown.join(", ")}`);
  if (!known.length) {
    console.log(`no workers of this machine — they live in ${dir}/<name>/`);
    return 0;
  }
  linkEngine(root, instance);
  const wanted = (c: { name: string }): boolean => !only.length || only.includes(c.name);
  const bin = (name: string): string => join(root, "node_modules", ".bin", name);
  const broken = found.broken.filter(wanted);
  const cells = own.filter(wanted);
  for (const b of broken) console.log(`❌ ${b.name}\n    ✗ ${b.problem}`);

  const typed = existsSync(bin("tsc"));
  const types = typed ? typeProblems(bin("tsc"), root, cells) : new Map<string, string>();
  let red = broken.length;
  for (const c of cells) {
    const problems = codeOutsideSteps(c.root).map((f) => `${f}: a worker keeps its code in steps/ and test/ only`);
    if (!isModulePackage(c.root)) problems.push(`package.json must say "type": "module"`);
    problems.push(...trustsAnybody(c.root).map((at) => `${at}: this connection checks no certificate, so a password goes to whoever answers (in Python: context=ssl.create_default_context())`));
    const type = types.get(c.name);
    if (type) problems.push(`types:\n${tail(type)}`);
    const test = testProblem(bin("tsx"), c);
    if (test) problems.push(test);

    console.log(`${problems.length ? "❌" : "✅"} ${c.name}`);
    for (const p of problems) console.log(`    ✗ ${p}`);
    if (!typed) console.log("    · types not checked: no TypeScript in this install");
    if (problems.length) red++;
  }
  return red ? 1 : 0;
}
