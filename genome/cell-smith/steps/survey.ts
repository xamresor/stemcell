// survey — the cheapest step in the organism, and the one that saves the most money.
//
// Before anything is drafted, ask the catalog: does this already exist? A duplicate cartridge is the
// expensive mistake (two half-maintained cells covering one contact rule, and a registry that
// delivers to both), and preventing it costs one directory listing. Zero LLM, by construction.
//
// Refusing is the WORK here, not a failure mode: "reuse task-intake" is a better answer than a
// second cell that consumes the same type.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadManifest, type CellManifest, type StepContext, type StepResult } from "@stem-cell/cell";

/** "a, b" | ["a","b"] | undefined → string[] */
export function asList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  return String(v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function readCatalog(cellsDir: string): CellManifest[] {
  if (!existsSync(cellsDir)) return [];
  const out: CellManifest[] = [];
  for (const entry of readdirSync(cellsDir)) {
    const manifest = join(cellsDir, entry, "cell.toml");
    if (!existsSync(manifest)) continue;
    try {
      out.push(loadManifest(manifest));
    } catch {
      // an unparseable sibling is the organism's problem, not this run's — health reports it
    }
  }
  return out;
}

export interface SurveyRequest {
  name: string;
  consumes: string[];
  produces: string[];
}

export interface SurveyVerdict {
  /** cells that already cover the whole request — building would duplicate them */
  covering: string[];
  /** cells sharing at least one type — the neighbours the new cell will compose with */
  neighbours: { name: string; shares: string[] }[];
  nameTaken: boolean;
}

/** Pure decision, so it is testable without a filesystem or a step engine. */
export function surveyCatalog(catalog: CellManifest[], req: SurveyRequest): SurveyVerdict {
  const covering: string[] = [];
  const neighbours: { name: string; shares: string[] }[] = [];
  for (const m of catalog) {
    const consumesAll = req.consumes.length > 0 && req.consumes.every((t) => m.consumes.includes(t));
    const producesAll = req.produces.length > 0 && req.produces.every((t) => m.produces.includes(t));
    if (consumesAll && producesAll) covering.push(m.name);
    const shares = [...req.consumes.filter((t) => m.produces.includes(t) || m.consumes.includes(t)), ...req.produces.filter((t) => m.consumes.includes(t))];
    if (shares.length) neighbours.push({ name: m.name, shares: [...new Set(shares)] });
  }
  return { covering, neighbours, nameTaken: catalog.some((m) => m.name === req.name) };
}

export default async function survey(ctx: StepContext): Promise<StepResult> {
  // the catalogue is both genome folders: what ships, and what this machine grew itself
  const shipped = join(ctx.paths.cellRoot, "..");
  const own = join(ctx.paths.instanceRoot, "genome");
  const req: SurveyRequest = {
    name: String(ctx.input.name),
    consumes: asList(ctx.input.consumes),
    produces: asList(ctx.input.produces),
  };
  const catalog = readCatalog(shipped);
  if (resolve(own) !== resolve(shipped)) catalog.push(...readCatalog(own).filter((m) => !catalog.some((c) => c.name === m.name)));
  const verdict = surveyCatalog(catalog, req);

  // Refusing IS the work here. needsHuman rather than a throw: same contract a worker has, and the
  // reason survives into the human inbox instead of being smuggled out as a missing file.
  if (verdict.nameTaken) {
    return { needsHuman: `a cell named "${req.name}" already exists — extend it or pick another name` };
  }
  if (verdict.covering.length) {
    // P1-duplicate-cell: the catalogue answers the request already, and saying so costs one directory
    // listing. Two half-maintained cells covering one contact rule is the expensive mistake.
    return { needsHuman: `the catalogue already covers this: ${verdict.covering.join(", ")} — reuse before building` };
  }

  // The output is a STRING on purpose: the draft prompt interpolates {{state.survey}} directly, and
  // an object would arrive as "[object Object]".
  const lines = [
    `catalog: ${catalog.length} cells`,
    verdict.neighbours.length
      ? `neighbours sharing types: ${verdict.neighbours.map((n) => `${n.name} (${n.shares.join(", ")})`).join("; ")}`
      : "neighbours sharing types: none — this cell starts a new chain",
    `nobody consumes ${req.consumes.join(", ") || "(nothing)"} and produces ${req.produces.join(", ") || "(nothing)"} together`,
  ];
  return { output: lines.join("\n") };
}
