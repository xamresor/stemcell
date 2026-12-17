// The landing stopwatch — how long a landing takes, stage by stage, landing after landing.
//
// Ported from v2 unchanged in substance, because the thing it exists to prevent has not changed: the
// measured numbers were 1.5 s of machine time and 2 h 35 m of wall clock, and only the second one is
// what a client experiences. A report that counts machine time alone would announce "we land in a
// second and a half" while the calendar says most of an afternoon.
//
// "We land in hours" is a claim; this makes it a number, and the same discipline the organism
// applies to token cost applies to deployment time: measure first, compress second, never the
// other way round. A stage that is never timed is a stage nobody optimises.
//
// Two kinds of stage, and mixing them up is how deployment stories lie:
//
//   machine — verify / install / health / switch: timed automatically by land.ts, exact.
//   human   — preparation, waiting for credentials, waiting for a client's IT: entered by hand
//             (`scripts/landlog.ts --note`), because they are the stages that actually dominate
//             a first landing and no script can see them.
//
// The log lives with the target's state (it survives releases, like the bus does) and is
// append-only JSONL: one line per stage, so a partial landing still leaves its evidence.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type StageKind = "machine" | "human";

/**
 * The human half of a landing, named so it is not forgotten. These are the stages that actually
 * dominate a first landing — deciding what this client needs, agreeing it, waiting for a mailbox or
 * an admin — and none of them is visible to a script. A report that counts only machine time would
 * announce "we land in 1.5 seconds" while the calendar says four days, which is not a metric but a
 * sales slogan. Recorded by hand: `scripts/landlog.ts --note thinking=2h`.
 */
export const HUMAN_STAGES = ["thinking", "planning", "negotiating", "waiting", "preparation"] as const;

export interface StageRecord {
  ts: string;
  /** one landing attempt — every stage of one attempt shares it */
  landing: string;
  id: string;
  version: string;
  stage: string;
  kind: StageKind;
  ms: number;
  ok: boolean;
  note?: string;
}

export class LandingLog {
  constructor(private readonly path: string) {}

  append(r: Omit<StageRecord, "ts">): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify({ ts: new Date().toISOString(), ...r }) + "\n");
  }

  read(): StageRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as StageRecord);
  }
}

export interface LandingSummary {
  landing: string;
  id: string;
  version: string;
  startedAt: string;
  /** every stage in the order it happened */
  stages: { stage: string; kind: StageKind; ms: number; ok: boolean; note?: string }[];
  machineMs: number;
  humanMs: number;
  /** machine + human — the wall clock a client would recognise */
  totalMs: number;
  /** false when nobody entered their own time: the total is then only half the truth */
  humanRecorded: boolean;
  ok: boolean;
}

export function summarize(records: StageRecord[]): LandingSummary[] {
  const byLanding = new Map<string, StageRecord[]>();
  for (const r of records) {
    const g = byLanding.get(r.landing) ?? [];
    g.push(r);
    byLanding.set(r.landing, g);
  }
  return [...byLanding.values()]
    .map((g) => {
      g.sort((a, b) => (a.ts < b.ts ? -1 : 1));
      const first = g[0]!;
      const machineMs = g.filter((r) => r.kind === "machine").reduce((s, r) => s + r.ms, 0);
      const humanMs = g.filter((r) => r.kind === "human").reduce((s, r) => s + r.ms, 0);
      return {
        landing: first.landing,
        id: first.id,
        version: first.version,
        startedAt: first.ts,
        stages: g.map(({ stage, kind, ms, ok, note }) => ({ stage, kind, ms, ok, ...(note ? { note } : {}) })),
        machineMs,
        humanMs,
        totalMs: machineMs + humanMs,
        humanRecorded: g.some((r) => r.kind === "human"),
        ok: g.every((r) => r.ok),
      };
    })
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

/** Median rather than mean: one pathological landing must not flatter or ruin the picture. */
export function medianByStage(summaries: LandingSummary[]): { stage: string; kind: StageKind; medianMs: number; n: number }[] {
  const byStage = new Map<string, { kind: StageKind; values: number[] }>();
  for (const s of summaries) {
    for (const st of s.stages) {
      const e = byStage.get(st.stage) ?? { kind: st.kind, values: [] };
      e.values.push(st.ms);
      byStage.set(st.stage, e);
    }
  }
  return [...byStage.entries()]
    .map(([stage, { kind, values }]) => {
      const v = [...values].sort((a, b) => a - b);
      const mid = Math.floor(v.length / 2);
      const medianMs = v.length % 2 ? v[mid]! : Math.round(((v[mid - 1] ?? 0) + (v[mid] ?? 0)) / 2);
      return { stage, kind, medianMs, n: v.length };
    })
    .sort((a, b) => b.medianMs - a.medianMs);
}

export const humanMs = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m`;
};

/** "45m", "2h", "90s", "3600000" — what a human types when logging their own stage. */
export function parseDuration(input: string): number | undefined {
  const m = input.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  switch ((m[2] ?? "ms").toLowerCase()) {
    case "h":
      return Math.round(n * 3_600_000);
    case "m":
      return Math.round(n * 60_000);
    case "s":
      return Math.round(n * 1000);
    default:
      return Math.round(n);
  }
}
