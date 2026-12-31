// What one cell is made of, and what its last runs came to: its manifest, its merged configuration with the
// secrets taken out, and the engine's own run records. Files only; nothing here opens a store.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { configLayers, loadLayeredConfig, looksLikeSecret } from "./config.js";
import { readCorrections } from "./corrections.js";
import { cellRootOf } from "./genomes.js";
import { priceText, type Spend } from "./spend.js";
import { loadManifest } from "./manifest.js";
import { measuredSummaries, type MeasuredSummary } from "./measure.js";

export interface StepAnatomy {
  name: string;
  executor: string;
  module?: string;
  worker?: string;
  when?: string;
  view?: string;
  action?: string;
  prompt?: string;
  record?: string;
  shapeOnly?: boolean;
}
export interface CellAnatomy {
  domain: string;
  workflow?: string;
  version?: string;
  consumes: string[];
  produces: string[];
  effects: string[];
  needs: string[];
  budget?: { maxUsdPerRun?: number };
  health?: { env?: string[]; config?: string[]; paths?: string[]; commands?: string[] };
  ui?: { tab: string; icon?: string };
  serve?: { path: string; kind: string }[];
  steps: StepAnatomy[];
  /** the files under steps/ — the scripts and workers the steps name */
  files: string[];
  /** the four config layers merged, secrets redacted by key */
  config: Record<string, unknown>;
  /** which layers actually contributed */
  layers: { organism: boolean; cell: boolean; localOrganism: boolean; localCell: boolean };
  /** what the owner told its model to do differently (corrections.ts) */
  corrections: string[];
  /** the last trial of other models on its own questions, for each step that had one (measure.ts) */
  measured: MeasuredSummary[];
  enabled: boolean;
}
export interface RunSummary extends Spend {
  run: string;
  task: string;
  outcome: string;
  ts: string;
  /** what it took, in words; empty when no model was asked */
  price: string;
  durationMs?: number;
  /** the "steps:" line of the record, as written */
  steps?: string;
  evidence: number;
  mistakes: string[];
  file: string;
}

/** Every value under a key that looks like a secret becomes "•••" — the shape stays, the value goes. */
export function redactConfig(value: unknown, trail: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v, i) => redactConfig(v, [...trail, String(i)]));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, looksLikeSecret(k) ? "•••" : redactConfig(v, [...trail, k])]));
  }
  return value;
}

function listFiles(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    if (e.isDirectory()) out.push(...listFiles(join(dir, e.name), `${prefix}${e.name}/`));
    else out.push(`${prefix}${e.name}`);
  }
  return out.sort();
}

/** What a cell is made of, read from its manifest and its four config layers. Undefined when the genome is not there. */
export function cellAnatomy(orgRoot: string, instanceRoot: string, name: string, enabled: boolean): CellAnatomy | undefined {
  const cellRoot = cellRootOf(orgRoot, instanceRoot, name);
  const manifestPath = join(cellRoot, "cell.toml");
  if (!existsSync(manifestPath)) return undefined;
  const m = loadManifest(manifestPath);
  const layers = configLayers(orgRoot, cellRoot, name, instanceRoot);
  // refuseSecrets:false — a secret in a config file is a defect the boot gate reports; the anatomy page must still
  // open on a broken deployment, and it redacts by key before anything is shown
  const config = loadLayeredConfig<Record<string, unknown>>(orgRoot, cellRoot, {}, { cellName: name, instanceRoot, refuseSecrets: false });
  return {
    domain: m.domain,
    ...(m.workflow ? { workflow: m.workflow } : {}),
    ...(m.cell_version ? { version: m.cell_version } : {}),
    consumes: m.consumes,
    produces: m.produces,
    effects: [...m.effects],
    needs: [...m.needs],
    ...(m.budget?.max_usd_per_run !== undefined ? { budget: { maxUsdPerRun: m.budget.max_usd_per_run } } : {}),
    ...(m.health ? { health: { ...(m.health.env ? { env: m.health.env } : {}), ...(m.health.config ? { config: m.health.config } : {}), ...(m.health.paths ? { paths: m.health.paths } : {}), ...(m.health.commands ? { commands: m.health.commands } : {}) } } : {}),
    ...(m.ui ? { ui: { tab: m.ui.tab, ...(m.ui.icon ? { icon: m.ui.icon } : {}) } } : {}),
    ...(m.serve ? { serve: m.serve.routes.map((r) => ({ path: r.path, kind: r.kind })) } : {}),
    steps: m.steps.map((st) => ({
      name: st.name,
      executor: st.executor,
      ...(st.module ? { module: st.module } : {}),
      ...(st.worker ? { worker: st.worker } : {}),
      ...(st.when ? { when: st.when } : {}),
      ...(st.view ? { view: st.view } : {}),
      ...(st.action ? { action: st.action } : {}),
      ...(st.prompt ? { prompt: st.prompt } : {}),
      ...(st.record ? { record: st.record } : {}),
      ...(st.shape_only ? { shapeOnly: true } : {}),
    })),
    files: listFiles(join(cellRoot, "steps")),
    config: redactConfig(config) as Record<string, unknown>,
    layers: { organism: layers.organism.present, cell: layers.cell.present, localOrganism: layers.localOrganism.present, localCell: layers.localCell.present },
    corrections: readCorrections(instanceRoot, name).lines,
    measured: measuredSummaries(join(instanceRoot, "out", "cells", name)),
    enabled,
  };
}

/** The engine's run records for one cell, newest first, parsed from the one format records.ts writes. */
export function readRunSummaries(runsDir: string, limit = 30): RunSummary[] {
  if (!existsSync(runsDir)) return [];
  const files = readdirSync(runsDir).filter((f) => f.endsWith(".md")).sort().reverse().slice(0, limit);
  const out: RunSummary[] = [];
  for (const f of files) {
    const text = readFileSync(join(runsDir, f), "utf8");
    const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const field = (k: string): string | undefined => new RegExp(`^${k}: (.*)$`, "m").exec(fm)?.[1]?.trim();
    const unq = (v: string | undefined): string => { if (v === undefined) return ""; try { return typeof JSON.parse(v) === "string" ? (JSON.parse(v) as string) : v; } catch { return v; } };
    const list = (v: string | undefined): string[] => { if (!v) return []; try { const a = JSON.parse(v) as unknown; return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
    const cost = field("cost_usd"); const counted = field("counted_usd"); const dur = field("duration_ms");
    const spend: Spend = { ...(cost ? { costUsd: Number(cost) } : {}), ...(counted ? { countedUsd: Number(counted) } : {}), ...(field("on_plan") === "true" ? { onPlan: true } : {}) };
    const steps = /^steps: (.*)$/m.exec(text)?.[1]?.trim();
    out.push({
      run: unq(field("run")) || f.replace(/\.md$/, ""),
      task: unq(field("task")),
      outcome: field("outcome") ?? "unknown",
      ts: unq(field("ts")),
      ...spend,
      price: priceText(spend),
      ...(dur !== undefined && dur !== "" ? { durationMs: Number(dur) } : {}),
      ...(steps ? { steps } : {}),
      evidence: (text.match(/^- \S+$/gm) ?? []).length,
      mistakes: list(field("mistakes")),
      file: join(runsDir, f),
    });
  }
  return out;
}
