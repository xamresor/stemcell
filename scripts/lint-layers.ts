#!/usr/bin/env tsx
// The gate that makes the layers real.
//
// In v2 the boundary between "machinery" and "what this cell does" was written in prose, and
// fourteen cells quietly crossed it: about 1600 lines of plumbing ended up inside cells, most of it
// declarations wearing TypeScript's clothes (`probes:` in fourteen cells, `needs:` in fourteen).
// Nobody did anything wrong — a rule that only a human can check is a rule that drifts.
//
// So it is checked here, and it is part of `npm run check`:
//
//   1. a cell contains no code outside its genome — no cell.ts, no plumbing (invariant 2)
//   2. layer 2 does not import a gene — machinery that knows one cell by name is not machinery
//   3. the medium imports neither, because the layer below must not know what stands on it
//
// Exit 1 with the file and the reason. No auto-fix: the fix is a decision about where code belongs.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Violation {
  file: string;
  rule: string;
  why: string;
}

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "out") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const CODE = /\.(ts|js|mjs|cjs|py|sh)$/;
const violations: Violation[] = [];

// ── rule 1 · a cell is a manifest, a genome and its tests ─────────────────────
// Allowed inside genome/<name>/: cell.toml, config.json, steps/**, test/**, prompts, docs.
// Anything executable anywhere else is machinery that leaked downward.
for (const name of readdirSync(join(ROOT, "genome"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
  const cellRoot = join(ROOT, "genome", name);
  for (const file of walk(cellRoot)) {
    const rel = relative(cellRoot, file);
    if (!CODE.test(rel)) continue;
    const top = rel.split("/")[0];
    if (top === "steps" || top === "test") continue;
    violations.push({
      file: relative(ROOT, file),
      rule: "1 · a cell contains no code outside its genome",
      why: "this is machinery, not a gene — move it into cell/ and declare what you needed in cell.toml",
    });
  }
}

// ── rules 2 and 3 · a layer never reaches upward ──────────────────────────────
const UPWARD: { from: string; forbidden: RegExp; rule: string; why: string }[] = [
  {
    from: "cell",
    forbidden: /from\s+["'][^"']*\/genome\//,
    rule: "2 · layer 2 does not import a gene",
    why: "machinery that knows one cell by name is not machinery — take it as data or as a port",
  },
  {
    from: "medium",
    forbidden: /from\s+["'][^"']*\/(cell|genome)\//,
    rule: "3 · the medium imports neither layer above it",
    why: "the medium can be anything only if it does not know what stands on it",
  },
];

for (const { from, forbidden, rule, why } of UPWARD) {
  for (const file of walk(join(ROOT, from))) {
    if (!/\.ts$/.test(file)) continue;
    for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
      if (forbidden.test(line)) violations.push({ file: `${relative(ROOT, file)}:${i + 1}`, rule, why });
    }
  }
}

if (!violations.length) {
  console.log("✅ layers hold — medium → cell → genome, and nothing reaches upward");
  process.exit(0);
}

console.error(`❌ ${violations.length} layer violation(s)\n`);
for (const v of violations) {
  console.error(`  ${v.file}`);
  console.error(`    broke: ${v.rule}`);
  console.error(`    fix:   ${v.why}\n`);
}
process.exit(1);
