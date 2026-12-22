// `stem-cell check [worker...]` — the repository's `npm run check`, for the workers of THIS machine.
//
// `npm run check` walks the engine's tree and must not know about anybody's private workers. Those live in
// `<instance>/genome/`, and without a check of their own they would be the one layer nobody tests.
// Four questions: does the manifest parse, is there code outside steps/, do the types hold, do the tests pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeOutsideSteps, findCells, isModulePackage, linkEngine, ownGenomeDir } from "../cell/src/genomes.js";

function run(bin: string, args: string[], cwd: string): { ok: boolean; output: string } {
  // NODE_TEST_CONTEXT leaking into a nested runner makes a red test exit 0 (see genome/cell-smith/steps/verify.ts)
  const { NODE_TEST_CONTEXT: _ctx, NODE_OPTIONS: _opts, ...env } = process.env;
  const r = spawnSync(bin, args, { cwd, encoding: "utf8", timeout: 10 * 60_000, env });
  return { ok: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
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
  const wanted = (name: string): boolean => !only.length || only.includes(name);
  const bin = (name: string): string => join(root, "node_modules", ".bin", name);
  const tail = (s: string): string => s.trim().split("\n").slice(-25).map((l) => `      ${l}`).join("\n");
  let red = 0;

  for (const b of found.broken.filter((x) => wanted(x.name))) {
    console.log(`❌ ${b.name}\n    ✗ ${b.problem}`);
    red++;
  }
  for (const c of own.filter((x) => wanted(x.name))) {
    const problems: string[] = [];
    const notes: string[] = [];
    for (const f of codeOutsideSteps(c.root)) problems.push(`${f}: a worker keeps its code in steps/ and test/ only`);
    if (!isModulePackage(c.root)) problems.push(`package.json must say "type": "module"`);

    if (existsSync(bin("tsc"))) {
      const tmp = mkdtempSync(join(tmpdir(), "stem-cell-check-"));
      try {
        writeFileSync(
          join(tmp, "tsconfig.json"),
          JSON.stringify({
            extends: join(root, "tsconfig.base.json"),
            compilerOptions: { typeRoots: [join(root, "node_modules", "@types")] },
            include: [`${c.root}/steps/**/*.ts`, `${c.root}/test/**/*.ts`],
          }),
        );
        const t = run(bin("tsc"), ["--noEmit", "-p", tmp], c.root);
        // TS18003 = no TypeScript at all, which is legal: a worker may be declarations only, or python
        if (!t.ok && !t.output.includes("TS18003")) problems.push(`types:\n${tail(t.output)}`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } else notes.push("types not checked: no TypeScript in this install");

    const testDir = join(c.root, "test");
    const tests = existsSync(testDir) ? readdirSync(testDir).filter((f) => /\.test\.(ts|mjs|js)$/.test(f)) : [];
    if (!tests.length) problems.push("no tests in test/ — a worker is born with them");
    else {
      const t = run(bin("tsx"), ["--test", ...tests.map((f) => join("test", f))], c.root);
      if (!t.ok) problems.push(`tests:\n${tail(t.output)}`);
    }
    console.log(`${problems.length ? "❌" : "✅"} ${c.name}`);
    for (const p of problems) console.log(`    ✗ ${p}`);
    for (const n of notes) console.log(`    · ${n}`);
    if (problems.length) red++;
  }
  return red ? 1 : 0;
}
