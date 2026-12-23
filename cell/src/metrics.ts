// The organism, in numbers a monitoring system already knows how to read.
//
// Until this existed the only way to see how the organism was doing was to open the console and look,
// which is fine for one owner watching one box and useless for the case that matters: nobody is
// looking, at three in the morning, and the backlog has been climbing for six hours.
//
// **Prometheus text, and deliberately not OTLP.** OTLP means a dependency, a background exporter, a
// collector to run, and a second thing that can be misconfigured — for an organism whose whole shipping
// story is "one signed tarball, no network at landing" that is a bad trade. The text exposition format
// is a string this file builds from the ports it is handed, every scraper on earth reads it, and the
// Otel collector reads it too via its prometheus receiver. If OTLP is ever genuinely needed, it is a
// receiver away and nothing here changes.
//
// Everything here is READ. It opens nothing the console does not already open, it computes nothing the
// pages do not already compute, and it is exactly as safe to expose as `/_health` — which is to say: on
// loopback, to somebody who could read the pages anyway.
import type { BudgetPort, DeliveryPort, JournalPort } from "@stem-cell/medium";
import { humanInbox, runsInLastHour } from "./projections.js";
import { judgeCopies, readHeartbeats } from "./liveness.js";

/** One cell, as much of it as the door knows without reading a manifest off disk. */
export interface MetricCell {
  name: string;
  enabled?: boolean;
  maxRunsPerHour?: number;
}

export interface MetricsInput {
  cells: MetricCell[];
  journal: JournalPort;
  delivery?: DeliveryPort;
  budget?: BudgetPort;
  nowMs: number;
  /** the release this instance is running, so a dashboard can tell a rollback from a restart */
  version?: string;
  /** how far back to count work waiting on a person; the console uses 90 days */
  inboxWindowDays?: number;
  /** the instance, so the heartbeats written by every long-lived process can be exported too */
  instanceRoot?: string;
}

/** Prometheus label values are quoted; a backslash, a quote or a newline in one would break the line. */
const esc = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

const labels = (l: Record<string, string>): string =>
  Object.entries(l)
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(",");

class Exposition {
  private readonly out: string[] = [];

  family(name: string, type: "gauge" | "counter", help: string): void {
    this.out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  }
  sample(name: string, value: number, l: Record<string, string> = {}): void {
    // NaN and Infinity are legal in the format but useless on a graph, and they are always a bug here
    const v = Number.isFinite(value) ? value : 0;
    this.out.push(Object.keys(l).length ? `${name}{${labels(l)}} ${v}` : `${name} ${v}`);
  }
  toString(): string {
    return `${this.out.join("\n")}\n`;
  }
}

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/**
 * The whole exposition, as a string.
 *
 * Which numbers, and why each one earns its line — a metric nobody would act on is a metric that makes
 * a dashboard longer and a decision no easier:
 *
 *   backlog          climbing means the cell is not keeping up. The first thing anyone looks at.
 *   dead_letters     any value above zero is a message a human must read. Not a rate — a count.
 *   runs_last_hour   against `max_runs_per_hour`: how close a cell is to its own throttle, which is the
 *                    difference between "quiet" and "gagged".
 *   waiting_for_human  work that is not stuck, it is waiting on a person. A very different alert.
 *   budget_*         remaining, not just spent: anabiosis arrives when remaining hits zero, and a graph
 *                    of spending does not tell you when that is.
 *   last_event       a cell that has not logged anything for hours is either idle or dead, and only the
 *                    person who knows the schedule can tell — so export the timestamp, not a verdict.
 */
export function renderMetrics(input: MetricsInput): string {
  const e = new Exposition();
  const windowDays = input.inboxWindowDays ?? 90;
  const since = new Date(input.nowMs - windowDays * 86_400_000).toISOString();
  const waiting = input.journal ? humanInbox(input.journal, since) : [];

  e.family("stemcell_up", "gauge", "1 when the door answering this scrape is alive. Always 1; its absence is the signal.");
  e.sample("stemcell_up", 1);

  if (input.version) {
    e.family("stemcell_build_info", "gauge", "The release this instance is running, as a label. Value is always 1.");
    e.sample("stemcell_build_info", 1, { version: input.version });
  }

  e.family("stemcell_cells", "gauge", "How many cells this door is serving.");
  e.sample("stemcell_cells", input.cells.length);

  e.family("stemcell_cell_enabled", "gauge", "1 when a cell's config switches it on, 0 when it is off.");
  for (const c of input.cells) e.sample("stemcell_cell_enabled", c.enabled === false ? 0 : 1, { cell: c.name });

  if (input.delivery) {
    e.family("stemcell_backlog", "gauge", "Messages this cell still owes: pending plus in flight.");
    for (const c of input.cells) e.sample("stemcell_backlog", input.delivery.depth(c.name), { cell: c.name });

    e.family("stemcell_dead_letters", "gauge", "Messages that killed their worker often enough to be buried. Above zero means a human must look.");
    for (const c of input.cells) e.sample("stemcell_dead_letters", input.delivery.deadCount(c.name), { cell: c.name });
  }

  e.family("stemcell_runs_last_hour", "gauge", "Runs this cell started in the last hour, against its own ceiling.");
  for (const c of input.cells) e.sample("stemcell_runs_last_hour", runsInLastHour(input.journal, c.name, input.nowMs), { cell: c.name });

  e.family("stemcell_max_runs_per_hour", "gauge", "The cell's declared throttle. Absent from the manifest means no ceiling, and no sample here.");
  for (const c of input.cells) if (c.maxRunsPerHour !== undefined) e.sample("stemcell_max_runs_per_hour", c.maxRunsPerHour, { cell: c.name });

  e.family("stemcell_waiting_for_human", "gauge", `Open needs_human items, over the last ${windowDays} days. Not stuck — waiting on a person.`);
  for (const c of input.cells) e.sample("stemcell_waiting_for_human", waiting.filter((w) => w.cell === c.name).length, { cell: c.name });

  e.family("stemcell_last_event_timestamp_seconds", "gauge", "Unix time of this cell's last journal line. Silence is either idle or dead, and only a human knows which.");
  for (const c of input.cells) {
    const last = input.journal.read({ cell: c.name, limit: 1 })[0];
    if (last?.ts) e.sample("stemcell_last_event_timestamp_seconds", Math.floor(Date.parse(last.ts) / 1000), { cell: c.name });
  }

  if (input.instanceRoot) {
    // A dead copy used to be invisible: the lease quietly covered for it and nothing said so. Two
    // gauges, because "gone" and "silent" want different alerts — one is restarted, the other is looked
    // at by a person before anybody starts a second one. See liveness.ts.
    const copies = judgeCopies(readHeartbeats(input.instanceRoot), input.nowMs);
    e.family("stemcell_copy_state", "gauge", "1 for the state this copy is in, 0 for the others: alive · gone (pid missing) · silent (running but not beating).");
    for (const c of copies) {
      for (const state of ["alive", "gone", "silent"] as const) {
        e.sample("stemcell_copy_state", c.state === state ? 1 : 0, { copy: c.id, role: c.role, state });
      }
    }
    e.family("stemcell_copy_heartbeat_age_seconds", "gauge", "How long since this copy last said it was working. It beats from inside its work loop, so a wedged loop stops beating.");
    for (const c of copies) e.sample("stemcell_copy_heartbeat_age_seconds", Math.round(c.ageMs / 1000), { copy: c.id, role: c.role });
    e.family("stemcell_copies_not_beating", "gauge", "Copies that are gone or silent. Above zero and nothing is coming back on its own.");
    e.sample("stemcell_copies_not_beating", copies.filter((c) => c.state !== "alive").length);
  }

  if (input.budget) {
    const limit = input.budget.limit();
    const spent = input.budget.spent();
    e.family("stemcell_budget_limit_usd", "gauge", "The pool this organism may spend, in USD.");
    e.sample("stemcell_budget_limit_usd", limit);
    e.family("stemcell_budget_spent_usd", "gauge", "Money actually gone, in USD, as the tools named it. Never the caps that were held.");
    e.sample("stemcell_budget_spent_usd", spent);
    e.family("stemcell_budget_assumed_usd", "gauge", "Taken for model calls that were cut and never named their price. An upper bound, and a sign that calls are being cut.");
    e.sample("stemcell_budget_assumed_usd", input.budget.assumed?.() ?? 0);
    const day = input.budget.dayLimit?.();
    if (day !== undefined) {
      e.family("stemcell_budget_day_limit_usd", "gauge", "What may be spent in any 24 hours, in USD.");
      e.sample("stemcell_budget_day_limit_usd", day);
    }
    e.family("stemcell_budget_remaining_usd", "gauge", "Still promisable after live holds. Reaching zero is anabiosis, not an error.");
    e.sample("stemcell_budget_remaining_usd", input.budget.remaining());
  }

  return e.toString();
}
