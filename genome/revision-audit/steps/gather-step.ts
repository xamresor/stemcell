// step "gather" — the organism's anatomy and run outcomes, as text a model can audit against. Zero tokens.
//
// Reads manifests through layer 2's loader (a declaration is machinery's to read), the four config layers to
// know what is switched on HERE, the run records to count how runs ended, and the schedule. Never a payload,
// never a card: the model is given shapes and counts, which is all "does a cell for this exist and run" needs.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { cellRootOf, loadLayeredConfig, loadManifest, type CellManifest, type StepContext, type StepResult } from "@stem-cell/cell";

export interface CellFacts {
  name: string;
  domain: string;
  workflow?: string;
  /** the one sentence the cartridge says about itself (package.json description) — the model's only view of PURPOSE */
  description: string;
  enabled: boolean;
  consumes: string[];
  produces: string[];
  effects: string[];
  steps: { name: string; executor: string; when?: string }[];
  health: string[];
  runs: { ok: number; failed: number; needs_human: number; last?: string };
}
export interface GatherOut {
  sent: number;
  version: number;
  rows: { id: string; quote: string; requirement: string; implicit: boolean }[];
  rowsText: string;
  cells: CellFacts[];
  cellsText: string;
  scheduleText: string;
  catalog: { name: string; consumes: string[]; produces: string[]; enabled: boolean }[];
}

export function readCatalog(genomeDir: string): CellManifest[] {
  if (!existsSync(genomeDir)) return [];
  const out: CellManifest[] = [];
  for (const entry of readdirSync(genomeDir).sort()) {
    const p = join(genomeDir, entry, "cell.toml");
    if (!existsSync(p)) continue;
    try { out.push(loadManifest(p)); } catch { /* an unparseable sibling is health's problem, not this audit's */ }
  }
  return out;
}

export function countRuns(runsDir: string, limit: number): CellFacts["runs"] {
  const r: CellFacts["runs"] = { ok: 0, failed: 0, needs_human: 0 };
  if (!existsSync(runsDir)) return r;
  const files = readdirSync(runsDir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, limit);
  for (const f of files) {
    const text = readFileSync(join(runsDir, f), "utf8");
    const outcome = /^outcome: (\w+)$/m.exec(text)?.[1];
    if (outcome === "ok") r.ok++; else if (outcome === "needs_human") r.needs_human++; else if (outcome === "failed") r.failed++;
    if (!r.last) { const ts = /^ts: "([^"]+)"$/m.exec(text)?.[1]; if (ts) r.last = ts; }
  }
  return r;
}

export function isEnabled(orgRoot: string, instanceRoot: string, name: string): boolean {
  try {
    const cfg = loadLayeredConfig<Record<string, unknown>>(orgRoot, cellRootOf(orgRoot, instanceRoot, name), {}, { cellName: name, instanceRoot, refuseSecrets: false });
    return cfg["enabled"] !== false;
  } catch { return false; }
}

export function cellsText(cells: CellFacts[]): string {
  return cells.map((c) => [
    `## ${c.name} (${c.domain}${c.workflow ? ` · chain ${c.workflow}` : ""})`,
    c.description ? `what it is for: ${c.description}` : "",
    `takes: ${c.consumes.join(", ") || "—"} → gives: ${c.produces.join(", ") || "—"}`,
    `steps: ${c.steps.map((s) => `${s.name}(${s.executor}${s.when ? `, when ${s.when}` : ""})`).join(" → ")}`,
    `effects: ${c.effects.join(", ") || "none"}${c.health.length ? ` · needs: ${c.health.join(", ")}` : ""}`,
    `runs: ok ${c.runs.ok} · failed ${c.runs.failed} · needs_human ${c.runs.needs_human}${c.runs.last ? ` · last ${c.runs.last.slice(0, 10)}` : " · never ran here"}`,
  ].filter(Boolean).join("\n")).join("\n\n");
}

export function readDescription(cellRoot: string): string {
  const p = join(cellRoot, "package.json");
  if (!existsSync(p)) return "";
  try { return String((JSON.parse(readFileSync(p, "utf8")) as { description?: string }).description ?? "").trim(); } catch { return ""; }
}

export default async function gatherStep(ctx: StepContext): Promise<StepResult> {
  const rows = (Array.isArray(ctx.input["rows"]) ? ctx.input["rows"] : []) as GatherOut["rows"];
  const version = Number(ctx.input["version"] ?? 0);
  const orgRoot = join(ctx.paths.cellRoot, "..", "..");
  const instanceRoot = ctx.paths.instanceRoot;
  const perCell = Number(ctx.config["runsPerCell"] ?? 50);

  const manifests = readCatalog(join(orgRoot, "genome"));
  // the workers of this machine count too; a name that ships is already in the list
  for (const m of readCatalog(join(instanceRoot, "genome"))) if (!manifests.some((x) => x.name === m.name)) manifests.push(m);
  const catalog = manifests.map((m) => ({ name: m.name, consumes: m.consumes, produces: m.produces, enabled: isEnabled(orgRoot, instanceRoot, m.name) }));
  const cells: CellFacts[] = manifests
    .filter((m) => catalog.find((c) => c.name === m.name)?.enabled)
    .map((m) => ({
      name: m.name, domain: m.domain, ...(m.workflow ? { workflow: m.workflow } : {}), enabled: true, description: readDescription(cellRootOf(orgRoot, instanceRoot, m.name)),
      consumes: m.consumes, produces: m.produces, effects: [...m.effects],
      steps: m.steps.map((s) => ({ name: s.name, executor: s.executor, ...(s.when ? { when: s.when } : {}) })),
      health: [...(m.health?.env ?? []).map((e) => `env ${e}`), ...(m.health?.config ?? []).map((c) => `config ${c}`), ...(m.health?.commands ?? []).map((c) => `command ${c}`)],
      runs: countRuns(join(instanceRoot, "runs", m.name), perCell),
    }));

  let scheduleText = "(no schedule found)";
  for (const p of [join(instanceRoot, "out", "config", "schedule.json"), join(orgRoot, "config", "schedule.json")]) {
    if (!existsSync(p)) continue;
    try {
      const s = JSON.parse(readFileSync(p, "utf8")) as { entries?: { emit: string; every: string; atHour?: number; why?: string }[] };
      scheduleText = (s.entries ?? []).map((e) => `- ${e.emit}: every ${e.every}${e.atHour !== undefined ? ` at ${e.atHour}:00` : ""}${e.why ? ` — ${e.why}` : ""}`).join("\n") || "(empty)";
      break;
    } catch { /* fall through to the next file */ }
  }

  const rowsText = rows.map((r) => `- ${r.id}${r.implicit ? " (implicit — a question)" : ""}: ${r.requirement}\n  owner's words: «${r.quote}»`).join("\n") || "(no rows)";
  return { output: { sent: rows.length, version, rows, rowsText, cells, cellsText: cellsText(cells), scheduleText, catalog } satisfies GatherOut };
}
