// The registry, and the contact rule.
//
// A.produces ∋ type ∈ B.consumes ⇒ A's envelope reaches B. That is the entire routing story, and it
// is why there is no wiring file and no orchestrator: a chain exists because two manifests happen to
// agree about a type. Routing is FAN-OUT to every consumer; dedupe on (cell, idempotency key) makes
// copies safe.
//
// The file is generated from the manifests, so it cannot flatter us — and re-read on mtime change, so
// adopting a cell does not need a restart.
import { readFileSync, statSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

export interface CellEntry {
  name: string;
  domain: string;
  /** the chain it belongs to, for people (chains.ts) */
  workflow?: string | undefined;
  consumes: string[];
  produces: string[];
  cell_contract_version: number;
  cell_version?: string;
  concurrency?: number;
  queue_limit?: number;
  max_runs_per_hour?: number;
  /** the steps, as names and executors only — enough to ask "how complex is this cell" and "which of
   *  its steps can reach a model", which are the two questions the nurse and the cheapening loop ask. */
  steps?: { name: string; executor: string }[];
  /** where this cell came from. A label, not a lock (docs/LAYERS.md R6). */
  origin?: "catalog" | "forged-local" | "third-party";
  ui?: { tab: string; group?: string; icon?: string; port?: number; order?: number };
}

export class Registry {
  private cells: CellEntry[] = [];
  private mtimeMs = 0;

  constructor(private readonly path: string) {
    this.reload();
  }

  /** Re-read if the file changed. A cheap poll beats a restart. */
  refresh(): void {
    const m = statSync(this.path).mtimeMs;
    if (m !== this.mtimeMs) this.reload();
  }

  private reload(): void {
    const doc = parseToml(readFileSync(this.path, "utf8")) as { cell?: CellEntry[] };
    this.cells = (doc.cell ?? []).map((c) => ({ concurrency: 1, queue_limit: 20, origin: "catalog" as const, ...c }));
    this.mtimeMs = statSync(this.path).mtimeMs;
    const names = new Set<string>();
    for (const c of this.cells) {
      if (names.has(c.name)) throw new Error(`registry: duplicate cell name "${c.name}"`);
      names.add(c.name);
    }
  }

  all(): CellEntry[] {
    return [...this.cells];
  }
  get(name: string): CellEntry | undefined {
    return this.cells.find((c) => c.name === name);
  }
  /** Fan-out: every cell whose consumes[] contains the type. */
  consumersOf(type: string): CellEntry[] {
    return this.cells.filter((c) => c.consumes.includes(type));
  }
}

/** A registry with no file behind it — for a single cell, a test, or a run with no organism. */
export class StaticRegistry {
  constructor(private readonly cells: CellEntry[]) {}
  refresh(): void {}
  all(): CellEntry[] {
    return [...this.cells];
  }
  get(name: string): CellEntry | undefined {
    return this.cells.find((c) => c.name === name);
  }
  consumersOf(type: string): CellEntry[] {
    return this.cells.filter((c) => c.consumes.includes(type));
  }
}

export type AnyRegistry = Pick<Registry, "all" | "get" | "consumersOf" | "refresh">;

export interface RegistryDrift {
  cell: string;
  problem: string;
}

/**
 * Does the routing table still describe the cells that exist?
 *
 * Asked at HEALTH time, not only by `gen-catalog --check`, because of the shape of the failure: a cell
 * renamed or a type edited without regenerating the registry breaks delivery SILENTLY. Every manifest
 * still parses, every cell still boots, every probe is green — and envelopes simply stop arriving,
 * because the contact rule is computed from this file. Nothing shouts.
 *
 * Comparing the generated text catches it too, but only where the generator can run. A landed release
 * is asked one question — "would you work here" — and it must be able to answer this part of it from
 * the manifests it carries.
 */
export function registryDrift(entries: CellEntry[], manifests: { name: string; consumes: string[]; produces: string[] }[]): RegistryDrift[] {
  const out: RegistryDrift[] = [];
  const byName = new Map(entries.map((e) => [e.name, e]));
  const same = (a: string[], b: string[]): boolean => {
    const [x, y] = [[...a].sort(), [...b].sort()];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  };

  for (const m of manifests) {
    const e = byName.get(m.name);
    if (!e) {
      out.push({ cell: m.name, problem: "not in the registry — nothing would ever be delivered to it" });
      continue;
    }
    if (!same(e.consumes, m.consumes)) out.push({ cell: m.name, problem: `registry consumes [${e.consumes}], the manifest says [${m.consumes}]` });
    if (!same(e.produces, m.produces)) out.push({ cell: m.name, problem: `registry produces [${e.produces}], the manifest says [${m.produces}]` });
  }
  const known = new Set(manifests.map((m) => m.name));
  for (const e of entries) {
    if (!known.has(e.name)) out.push({ cell: e.name, problem: "the registry names a cell that does not exist here — a wire to nowhere" });
  }
  return out;
}
