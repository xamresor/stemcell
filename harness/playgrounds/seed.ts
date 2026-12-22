// The seed stage of the playground suite: hand a business task to an agent, then grade what it built.
//
// This is the expensive half — it spawns a real model and spends real money — so it is opt-in
// (`--with-seed`) and capped per playground: the agent gets the ceiling and stops itself, and the bill is read after. Everything else in the suite stays free.
//
// What is graded, and what is deliberately not:
//
//   graded (machine)     a cell exists · its manifest parses · its own tests pass · it is healthy ·
//                        it speaks the envelope types the business needs · it carries no secrets
//   NOT graded (human)   whether the business would be happy. No script can judge that, and
//                        pretending otherwise is how a suite starts lying.
//
// So a green here means "the seed produced a valid, tested, healthy cell that matches the declared
// contract". It does not mean the product is right. The report says so in those words.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkCell, loadLayeredConfig, loadManifest, type CellManifest } from "../../cell/src/index.js";
import type { Playground } from "./playgrounds.js";

export interface SeedOutcome {
  ran: boolean;
  /** files already dirty BEFORE the agent started — not its doing */
  dirtyBefore: string[];
  costUsd: number;
  ms: number;
  /** cells that did not exist before this run */
  newCells: string[];
  error?: string;
}

export interface GradeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export const cellsIn = (codeRoot: string): string[] =>
  existsSync(join(codeRoot, "genome"))
    ? readdirSync(join(codeRoot, "genome")).filter((d) => existsSync(join(codeRoot, "genome", d, "cell.toml"))).sort()
    : [];

/** The brief. Short on purpose: the rules live in the repo and the agent is told to read them. */
export function brief(pg: Playground, codeRoot: string, instance: string): string {
  return `You are a seed agent. Build what this business needs, as cells of the organism in ${codeRoot}.

THE BUSINESS
${pg.business}

WHAT THEY WANT
${pg.task}

WHAT IS ABSENT HERE (do not invent it, do not fake it)
${pg.absent.map((a) => `- ${a}`).join("\n")}

THE CONTRACT YOUR CELLS MUST SPEAK
consumes: ${pg.contract.consumes.join(", ")}
produces: ${pg.contract.produces.join(", ")}

RULES
1. Read docs/LAYERS.md first — the three layers and the seven rules — then CLAUDE.md for the ten
   invariants, then genome/spool-janitor and genome/day-brief as shape references. They are binding.
   In particular: one parameter-free implementation per external rail; unknowns become config
   defaults, never silent stubs; a missing human-only input means STOP and list it.
2. Write only inside genome/<new-cell-name>/. Do not modify existing cells, layer 1, layer 2, the
   registry, or anything under harness/.
3. Every cell you create needs: cell.toml, config.json, package.json, its genome under steps/, and
   tests that pass. There is NO run.ts and NO cell.ts — a cell contains no code outside steps/, and
   the smallest legal cell (genome/spool-janitor) has none at all. A window is a [serve] block and
   never a port; reading the journal is executor = "observe"; housekeeping is executor = "maintain";
   a loop is nothing, because a tick is an ordinary envelope. Mock any ai step — a test must never
   spend money.
4. This deployment's data lives at ${instance}. Nothing you write may depend on a path outside the
   cell except through config.
5. If the honest answer is "this business needs something the organism cannot do yet", say that
   plainly and explain what is missing. That is a valid, valuable outcome — a plausible cell that
   does not really work is not.

Finish with a short report: what you built, what you chose and why, what you refused to invent.`;
}

/** What git already considers changed. The seed is judged against THIS, not against a clean tree —
 *  otherwise the operator's own work in progress is reported as the agent touching things. */
export function dirtyFiles(codeRoot: string): string[] {
  try {
    return execFileSync("git", ["status", "--porcelain"], { cwd: codeRoot, encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3));
  } catch {
    return [];
  }
}

export function runSeed(pg: Playground, codeRoot: string, instance: string, opts: { capUsd: number; model: string; timeoutMs: number }): SeedOutcome {
  const before = cellsIn(codeRoot);
  const dirtyBefore = dirtyFiles(codeRoot);
  const t0 = Date.now();
  if (spawnSync("which", ["claude"]).status !== 0) {
    return { ran: false, dirtyBefore, costUsd: 0, ms: 0, newCells: [], error: "claude is not on PATH" };
  }
  let costUsd: number | undefined;
  let error: string | undefined;
  try {
    const out = execFileSync(
      "claude",
      [
        "-p", brief(pg, codeRoot, instance),
        "--model", opts.model,
        "--allowedTools", "Read,Grep,Glob,Write,Edit,Bash(ls:*),Bash(cat:*),Bash(npx tsx:*)",
        "--output-format", "json",
        "--max-budget-usd", String(opts.capUsd),
      ],
      { cwd: codeRoot, encoding: "utf8", timeout: opts.timeoutMs, maxBuffer: 32 * 1024 * 1024 },
    );
    const parsed = JSON.parse(out) as { total_cost_usd?: number };
    costUsd = parsed.total_cost_usd;
  } catch (e) {
    const err = e as { stdout?: string; message?: string };
    try {
      costUsd = (JSON.parse(err.stdout ?? "{}") as { total_cost_usd?: number }).total_cost_usd;
    } catch {
      /* no cost reported */
    }
    error = (err.message ?? "agent failed").split("\n")[0];
  }
  // An agent that was killed says nothing about money. Unknown is written down as all of it, never as free.
  if (costUsd === undefined) {
    costUsd = opts.capUsd;
    error = `${error ? `${error}; ` : ""}no cost was reported, so the whole cap is counted`;
  }
  const after = cellsIn(codeRoot);
  return {
    ran: true,
    dirtyBefore,
    costUsd,
    ms: Date.now() - t0,
    newCells: after.filter((c) => !before.includes(c)),
    ...(error ? { error } : {}),
    ...(costUsd > opts.capUsd ? { error: `${error ? error + "; " : ""}overran the cap: $${costUsd.toFixed(2)} of $${opts.capUsd.toFixed(2)}` } : {}),
  };
}

/** Grade what is on disk. The agent's report is not consulted (invariant 4). */
export async function gradeSeed(pg: Playground, codeRoot: string, newCells: string[], dirtyBefore: string[] = []): Promise<GradeCheck[]> {
  const checks: GradeCheck[] = [];
  const add = (name: string, ok: boolean, detail: string): void => void checks.push({ name, ok, detail });

  add("built something", newCells.length > 0, newCells.length ? newCells.join(", ") : "no new cell appeared");
  if (!newCells.length) return checks;

  const manifests: CellManifest[] = [];
  for (const name of newCells) {
    const dir = join(codeRoot, "genome", name);
    try {
      manifests.push(loadManifest(join(dir, "cell.toml")));
    } catch (e) {
      add(`manifest:${name}`, false, String(e).split("\n")[0]!.slice(0, 120));
    }
  }
  add("manifests parse", manifests.length === newCells.length, `${manifests.length}/${newCells.length}`);

  // the contract: does anything the seed built actually speak the types the business needs?
  const consumes = new Set(manifests.flatMap((m) => m.consumes));
  const produces = new Set(manifests.flatMap((m) => m.produces));
  const missingIn = pg.contract.consumes.filter((t) => !consumes.has(t));
  const missingOut = pg.contract.produces.filter((t) => !produces.has(t));
  add("consumes the declared types", missingIn.length === 0, missingIn.length ? `missing: ${missingIn.join(", ")}` : [...consumes].join(", "));
  add("produces the declared types", missingOut.length === 0, missingOut.length ? `missing: ${missingOut.join(", ")}` : [...produces].join(", "));

  for (const m of manifests) {
    const dir = join(codeRoot, "genome", m.name);
    const testDir = join(dir, "test");
    const testFiles = existsSync(testDir) ? readdirSync(testDir).filter((f) => /\.test\.(ts|mjs)$/.test(f)) : [];
    if (!testFiles.length) {
      add(`tests:${m.name}`, false, "no tests — a cell is born with them");
    } else {
      const { NODE_TEST_CONTEXT: _c, NODE_OPTIONS: _o, ...env } = process.env;
      const res = spawnSync(join(codeRoot, "node_modules", ".bin", "tsx"), ["--test", ...testFiles.map((f) => join("test", f))], {
        cwd: dir,
        encoding: "utf8",
        timeout: 5 * 60_000,
        env,
      });
      add(`tests:${m.name}`, res.status === 0, res.status === 0 ? `${testFiles.length} file(s) green` : String(res.stdout ?? "").split("\n").slice(-3).join(" ").slice(0, 120));
    }

    const health = await checkCell({
      manifest: m,
      config: {},
      paths: { cellRoot: dir, cellOut: join(dir, "out"), cellRuns: join(dir, "runs"), instanceRoot: codeRoot },
      enabled: true,
      grants: m.effects, // graded on its own terms; what a DEPLOYMENT grants is a later question
    });
    add(`health:${m.name}`, health.ok, health.probes.map((p) => `${p.ok ? "" : "❗"}${p.label}`).join(" "));

    try {
      loadLayeredConfig(codeRoot, dir, {}, { cellName: m.name });
      add(`config:${m.name}`, true, "loads, no secrets");
    } catch (e) {
      add(`config:${m.name}`, false, String(e).split("—")[0]!.slice(0, 100));
    }
  }

  // the seed was told not to touch anything else — judged against what was already dirty when it
  // started, so the operator's own work in progress is not blamed on the agent
  const wasDirty = new Set(dirtyBefore);
  const touched = dirtyFiles(codeRoot).filter((f) => !wasDirty.has(f) && !newCells.some((c) => f.startsWith(`genome/${c}`)));
  add("touched nothing else", touched.length === 0, touched.length ? touched.slice(0, 4).join(", ") : "only its own cell");
  return checks;
}

export const readReport = (codeRoot: string, cell: string): string =>
  ["README.md", "REPORT.md"].map((f) => join(codeRoot, "genome", cell, f)).filter(existsSync).map((f) => readFileSync(f, "utf8")).join("\n").slice(0, 400);
