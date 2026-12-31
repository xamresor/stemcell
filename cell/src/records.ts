// The ONE run-record writer.
//
// v1 grew six hand-rolled copies of this format, and the newest cell had already drifted — extra
// fields, a different filename — which broke the only promise that makes runs/ useful: that it is a
// uniformly parseable corpus a cell can query before acting. Schema changes happen here, or they do
// not happen.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Spend } from "./spend.js";

export interface RunRecord extends Spend {
  cell: string;
  task: string;
  workflow?: string | undefined;
  outcome: "ok" | "failed" | "needs_human";
  /** where the task→behaviour mapping came from: deterministic | catalog | llm-assist | command */
  mappingSource?: string;
  mistakes?: string[];
  /** the owner's standing words the model read in this run (corrections.ts) */
  corrections?: string[];
  durationMs?: number;
  /** free-form markdown: what happened, in prose */
  body: string;
}

const esc = (s: string) => JSON.stringify(s); // YAML-safe scalar
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

/** Writes `<runsDir>/<YYYY-MM-DD>-<cell>-<task>-<sha8>.md` and returns the path. */
export function writeRunRecord(runsDir: string, r: RunRecord, idemKey?: string, nowMs: number = Date.now()): string {
  mkdirSync(runsDir, { recursive: true });
  const now = new Date(nowMs);
  const date = now.toISOString().slice(0, 10);
  const sha8 = createHash("sha256")
    .update(idemKey ?? `${r.cell}:${r.task}:${now.toISOString()}`)
    .digest("hex")
    .slice(0, 8);
  const name = `${date}-${slug(r.cell)}-${slug(r.task)}-${sha8}`;
  const path = join(runsDir, `${name}.md`);
  writeFileSync(
    path,
    [
      "---",
      `run: ${esc(name)}`,
      `cell: ${esc(r.cell)}`,
      `task: ${esc(r.task)}`,
      ...(r.workflow ? [`workflow: ${esc(r.workflow)}`] : []),
      `outcome: ${r.outcome}`,
      `mapping_source: ${esc(r.mappingSource ?? "deterministic")}`,
      `mistakes: [${(r.mistakes ?? []).map(esc).join(", ")}]`,
      `corrections: [${(r.corrections ?? []).map(esc).join(", ")}]`,
      ...(r.costUsd !== undefined ? [`cost_usd: ${r.costUsd}`] : []),
      ...(r.countedUsd ? [`counted_usd: ${r.countedUsd}`] : []),
      ...(r.onPlan ? ["on_plan: true"] : []),
      ...(r.durationMs !== undefined ? [`duration_ms: ${r.durationMs}`] : []),
      `ts: ${esc(now.toISOString())}`,
      "---",
      "",
      r.body.trim(),
      "",
    ].join("\n"),
  );
  return path;
}
