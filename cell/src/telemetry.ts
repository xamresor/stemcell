// OpenTelemetry: the journal, told to whatever monitoring the owner has.
//
// WHY (2026-12-23). `/_metrics` answers a Prometheus that comes and asks. Most services want to be told instead (Grafana,
// Jaeger, Langfuse, Honeycomb, Datadog and others take the same format), and no gauge shows how one message went through
// four workers. Here a run is a span, its steps are spans under it, and the run that asked for it is its parent.
//
// No library and no process of its own: the format is JSON over HTTP, and everything it needs is in the journal. A
// finished run is told once. The place reached is kept in a file, so a restart, or a collector that is away for a day,
// loses nothing. A process that dies between telling and writing the place down tells the last runs again, under the
// same ids.
//
// What leaves the machine: names of workers, steps, models and message types; times, tokens, prices, outcomes. Never a
// prompt, an answer or a note, and a run's own name only as a hash, because it may hold somebody's address. The owner
// can add the notes and the names (STEM_CELL_TELEMETRY_NOTES=1).
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isNear, loadJson, postJson, saveJson, takeLock, type BudgetPort, type ClockPort, type DeliveryPort, type JournalPort, type StepEvent } from "@stem-cell/medium";
import { TELEMETRY, humanInbox } from "./projections.js";
import { runLines, type RunLine } from "./run-line.js";
import { hideSecrets } from "./secrets.js";

type Env = Record<string, string | undefined>;

interface Target {
  url: string;
  headers: Record<string, string>;
}

export interface TelemetryConfig {
  traces?: Target;
  metrics?: Target;
  resource: Record<string, string>;
  timeoutMs: number;
  /** also tell the notes, the reasons and the runs' own names */
  notes: boolean;
}

/** The variables that hold a key. No worker and no model has a use for them. */
export const TELEMETRY_KEYS = ["OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_HEADERS"];

/** The usual OpenTelemetry variables. Without an address it is off: nothing is sent to a default one. */
export function telemetryConfig(env: Env, version: string): TelemetryConfig | undefined {
  if (env.OTEL_SDK_DISABLED === "true") return undefined;
  const [traces, metrics] = [target(env, "TRACES"), target(env, "METRICS")];
  if (!traces && !metrics) return undefined;
  return {
    ...(traces ? { traces } : {}),
    ...(metrics ? { metrics } : {}),
    resource: { "service.name": "stem-cell", "service.version": version, ...pairs("OTEL_RESOURCE_ATTRIBUTES", env.OTEL_RESOURCE_ATTRIBUTES), ...(env.OTEL_SERVICE_NAME ? { "service.name": env.OTEL_SERVICE_NAME } : {}) },
    timeoutMs: Number(env.OTEL_EXPORTER_OTLP_TIMEOUT) || 10_000,
    notes: env.STEM_CELL_TELEMETRY_NOTES === "1",
  };
}

function target(env: Env, kind: "TRACES" | "METRICS"): Target | undefined {
  if (env[`OTEL_${kind}_EXPORTER`] === "none") return undefined;
  const own = env[`OTEL_EXPORTER_OTLP_${kind}_ENDPOINT`];
  const address = own || env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!address) return undefined;
  if ((env[`OTEL_EXPORTER_OTLP_${kind}_PROTOCOL`] || env.OTEL_EXPORTER_OTLP_PROTOCOL) === "grpc") {
    throw new Error("telemetry goes over HTTP here, not over grpc: give the collector's HTTP address (usually port 4318) and set OTEL_EXPORTER_OTLP_PROTOCOL=http/json");
  }
  if (!/^https?:\/\/./.test(address) || !URL.canParse(address)) throw new Error("the address for telemetry must look like http://localhost:4318");
  const url = new URL(address);
  if (!own) url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/${kind.toLowerCase()}`;
  const name = env[`OTEL_EXPORTER_OTLP_${kind}_HEADERS`] ? `OTEL_EXPORTER_OTLP_${kind}_HEADERS` : "OTEL_EXPORTER_OTLP_HEADERS";
  const headers = pairs(name, env[name]);
  if (Object.keys(headers).length && url.protocol === "http:" && !isNear(url.hostname)) throw new Error(`${url.host} would be sent the key in the open: give its https address`);
  return { url: url.href, headers };
}

/** "a=1,b=2" with percent-encoded parts, the way OpenTelemetry writes lists. */
function pairs(name: string, text = ""): Record<string, string> {
  const read = (part: string): string => {
    try {
      return decodeURIComponent(part.trim());
    } catch {
      return part.trim();
    }
  };
  const parts = text.split(",").filter((p) => p.trim());
  if (parts.some((p) => p.indexOf("=") < 1)) throw new Error(`${name} must be a list like name=value,other=value`); // the text may be a key, so it is not shown
  return Object.fromEntries(parts.map((p) => [read(p.slice(0, p.indexOf("="))), read(p.slice(p.indexOf("=") + 1))]));
}

// ── the words of the format ───────────────────────────────────────────────────

type Value = string | number | boolean | { doubleValue: number } | undefined;

/** A price is a fraction also when it happens to be a whole dollar: a column that changes its type breaks a dashboard. */
const money = (n: number | undefined): Value => (n === undefined ? undefined : { doubleValue: n });
const attributes = (all: Record<string, Value>): unknown[] => Object.entries(all).flatMap(([key, v]) => (v === undefined ? [] : [{ key, value: valueOf(v) }]));

function valueOf(v: Exclude<Value, undefined>): unknown {
  if (typeof v === "object") return v;
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
}

const nano = (ms: number): string => String(BigInt(Math.round(ms)) * 1_000_000n);
const hash = (length: number, ...parts: string[]): string => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, length);
/** Ours are already what the format asks for, so the owner can look a message up by its own number. */
const traceIdOf = (trace: string): string => (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(trace) ? trace.replaceAll("-", "") : hash(32, trace));
const runSpanId = (cell: string, runId: string): string => hash(16, cell, runId);

/**
 * When it began and when it ended. The journal knows milliseconds, and Jaeger marks a span without any length as a broken
 * clock (seen 2026-12-23), so what took less than one is given a microsecond.
 */
const timesOf = (ts: string, ms: number): [start: bigint, end: bigint] => {
  const end = BigInt(Date.parse(ts)) * 1_000_000n;
  return [end - (BigInt(Math.round(ms)) * 1_000_000n || 1000n), end];
};

const INTERNAL = 1;
const CLIENT = 3;
const FAILED = { "error.type": "_OTHER" };

/** Did this step ask a model? A step of code may have, when it was not sure or when it was being checked. */
const askedModel = (e: StepEvent): boolean =>
  e.model !== undefined || e.tokens !== undefined || ((e.executor === "ai" || e.executor === "shadow") && (e.costUsd !== undefined || e.countedUsd !== undefined || e.onPlan === true));

const modelWords = (e: StepEvent): Record<string, Value> => ({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": e.provider, "gen_ai.response.model": e.model, ...(e.status === "failed" ? FAILED : {}) });

function runSpan(r: RunLine, steps: StepEvent[], notes: boolean): unknown {
  // rounding lets a first step begin a millisecond before its run, and a tool takes that for two machines whose clocks differ
  const times = [timesOf(r.ts, r.ms), ...steps.map((e) => timesOf(e.ts, e.ms))];
  const start = times.map(([s]) => s).reduce((a, b) => (b < a ? b : a));
  const end = times.map(([, e]) => e).reduce((a, b) => (b > a ? b : a));
  const failed = r.outcome === "failed";
  return {
    traceId: traceIdOf(r.trace),
    spanId: runSpanId(r.cell, r.runId),
    ...(r.cause !== undefined ? { parentSpanId: runSpanId(r.source, r.cause) } : {}),
    name: `invoke_agent ${r.cell}`,
    kind: INTERNAL,
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(end),
    attributes: attributes({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": r.cell,
      "stem_cell.outcome": r.outcome,
      "stem_cell.message.type": r.type,
      "stem_cell.asked_by": r.source,
      "stem_cell.run.cost_usd": money(r.spend.costUsd),
      ...(failed ? FAILED : {}),
      ...(notes ? { "stem_cell.run": r.runId } : {}),
    }),
    status: failed ? { code: 2, ...(notes && r.error !== undefined ? { message: r.error } : {}) } : { code: 0 },
  };
}

function stepSpan(r: RunLine, e: StepEvent, notes: boolean): unknown {
  const [start, end] = timesOf(e.ts, e.ms);
  const asked = askedModel(e);
  const failed = e.status === "failed";
  return {
    traceId: traceIdOf(r.trace),
    spanId: hash(16, e.cell, e.runId, e.step, e.ts),
    parentSpanId: runSpanId(r.cell, r.runId),
    name: asked ? `chat ${e.model ?? ""}`.trim() : e.step,
    kind: asked ? CLIENT : INTERNAL,
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(end),
    attributes: attributes({
      ...(asked
        ? {
            ...modelWords(e),
            "gen_ai.usage.input_tokens": e.tokens?.input,
            "gen_ai.usage.output_tokens": e.tokens?.output,
            "gen_ai.usage.cache_read.input_tokens": e.tokens?.cachedInput,
            "stem_cell.cost_usd": money(e.costUsd),
            "stem_cell.cost_assumed_usd": money(e.countedUsd),
            "stem_cell.on_plan": e.onPlan,
          }
        : failed
          ? FAILED
          : {}),
      "gen_ai.agent.name": e.cell,
      "stem_cell.step": e.step,
      "stem_cell.executor": e.executor,
      "stem_cell.status": e.status ?? "ok",
      "stem_cell.shadow_matched": e.shadowMatched,
      ...(notes ? { "stem_cell.note": e.note } : {}),
    }),
    status: failed ? { code: 2, ...(notes && e.note !== undefined ? { message: e.note } : {}) } : { code: 0 },
  };
}

// ── the sums ──────────────────────────────────────────────────────────────────

const doubling = (first: number, count: number, factor = 2): number[] => Array.from({ length: count }, (_, i) => Number((first * factor ** i).toFixed(2)));

/** `buckets` = a histogram, otherwise a sum that only grows. The gen_ai names and buckets are the convention's. */
const SUMS: Record<string, { unit: string; buckets?: number[]; whole?: boolean }> = {
  "gen_ai.client.inference.duration": { unit: "s", buckets: doubling(0.01, 14) },
  "gen_ai.client.inference.operation.input_tokens": { unit: "{token}", buckets: doubling(1, 14, 4) },
  "gen_ai.client.inference.operation.output_tokens": { unit: "{token}", buckets: doubling(1, 14, 4) },
  "stem_cell.run.duration": { unit: "s", buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800] },
  "stem_cell.runs": { unit: "{run}", whole: true },
  "stem_cell.cost": { unit: "USD" },
  "stem_cell.cost.assumed": { unit: "USD" },
};

interface Sum {
  count: number;
  sum: number;
  buckets?: number[];
}

/** By metric, then by its attributes as JSON. */
type Sums = Record<string, Record<string, Sum>>;

function add(sums: Sums, name: string, value: number | undefined, about: Record<string, Value>): void {
  if (value === undefined) return;
  const { buckets } = SUMS[name]!;
  const s = ((sums[name] ??= {})[JSON.stringify(about)] ??= { count: 0, sum: 0, ...(buckets ? { buckets: new Array<number>(buckets.length + 1).fill(0) } : {}) });
  s.count++;
  s.sum += value;
  if (buckets) {
    const at = buckets.findIndex((bound) => value <= bound);
    s.buckets![at < 0 ? buckets.length : at]!++;
  }
}

function count(sums: Sums, r: RunLine, steps: StepEvent[]): void {
  const how = { "gen_ai.agent.name": r.cell, "stem_cell.outcome": r.outcome };
  add(sums, "stem_cell.runs", 1, how);
  add(sums, "stem_cell.run.duration", r.ms / 1000, how);
  for (const e of steps.filter(askedModel)) {
    const words = modelWords(e);
    add(sums, "gen_ai.client.inference.duration", e.ms / 1000, words);
    add(sums, "gen_ai.client.inference.operation.input_tokens", e.tokens?.input, words);
    add(sums, "gen_ai.client.inference.operation.output_tokens", e.tokens?.output, words);
    const whose = { "gen_ai.agent.name": e.cell, "gen_ai.response.model": e.model };
    add(sums, "stem_cell.cost", e.costUsd, whose);
    add(sums, "stem_cell.cost.assumed", e.countedUsd, whose);
  }
}

const CUMULATIVE = 2;

function sumMetrics(sums: Sums, since: number, now: number): unknown[] {
  const times = { startTimeUnixNano: nano(since), timeUnixNano: nano(now) };
  return Object.entries(sums).map(([name, points]) => {
    const { unit, buckets, whole } = SUMS[name]!;
    const dataPoints = Object.entries(points).map(([about, s]) => ({
      attributes: attributes(JSON.parse(about) as Record<string, Value>),
      ...times,
      ...(buckets ? { count: String(s.count), sum: s.sum, bucketCounts: s.buckets!.map(String), explicitBounds: buckets } : whole ? { asInt: String(s.sum) } : { asDouble: s.sum }),
    }));
    const shape = { aggregationTemporality: CUMULATIVE, dataPoints };
    return { name, unit, ...(buckets ? { histogram: shape } : { sum: { ...shape, isMonotonic: true } }) };
  });
}

// ── telling it ────────────────────────────────────────────────────────────────

/** A line may land after a later one, written by another process: this far back is looked at again. */
const LATE_MS = 60_000;
/** An interrupted run goes on under its own name for at most a day (progress.ts), so its first steps may be that old. */
const OLDEST_STEP_MS = 24 * 3_600_000;
const BATCH = 50;
const BATCHES_A_TICK = 20;
const METRICS_EVERY_MS = 60_000;
const AWAY_TOO_LONG_MS = 3_600_000;
/** They say that THIS cannot be read, now or later. Everything else is worth another try. */
const UNREADABLE = new Set([400, 413, 422]);

interface Trouble {
  why: string;
  /** the same again would be refused again */
  unreadable?: boolean;
  /** they are busy or not there, and nothing the owner does would help */
  away?: boolean;
}

/** One of the two addresses, and how it has been going there. */
class Line {
  /** stands until something is taken again */
  trouble: Trouble | undefined;
  private since = 0;
  private tries = 0;
  private waitUntil = 0;

  constructor(
    private readonly what: "traces" | "metrics",
    private readonly to: Target,
    private readonly o: TelemetryOptions,
  ) {}

  get waits(): boolean {
    return this.o.clock.now() < this.waitUntil;
  }

  /** Is there something here that a person should hear about? */
  get needsPerson(): boolean {
    return this.trouble !== undefined && (!this.trouble.away || this.o.clock.now() - this.since >= AWAY_TOO_LONG_MS);
  }

  /** Was it taken? If not, `trouble` says why, and unless it cannot be read at all, how long to wait is decided here. */
  async post(body: unknown): Promise<boolean> {
    const { trouble, waitMs } = await this.ask(body);
    if (!trouble) {
      this.trouble = undefined;
      this.tries = 0;
      return true;
    }
    const now = this.o.clock.now();
    if (!this.trouble) this.since = now;
    this.trouble = trouble;
    if (!trouble.unreadable) this.waitUntil = now + Math.min(waitMs ?? 15_000 * 2 ** Math.min(this.tries++, 6), 10 * 60_000);
    return false;
  }

  private async ask(body: unknown): Promise<{ trouble?: Trouble; waitMs?: number }> {
    const { host } = new URL(this.to.url);
    let answer;
    try {
      answer = await postJson(this.to.url, body, { signal: AbortSignal.timeout(this.o.config.timeoutMs), headers: this.to.headers });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return { trouble: { away: true, why: `${host} does not answer (${err.name === "TimeoutError" ? "too slow" : (err.code ?? err.message)})` } };
    }
    const said = answer.json as { message?: unknown; error?: unknown; partialSuccess?: Record<string, unknown> } | undefined;
    if (answer.status >= 200 && answer.status < 300) {
      const part = said?.partialSuccess;
      const refused = Number(part?.rejectedSpans ?? part?.rejectedDataPoints ?? 0);
      if (refused) this.o.log?.(`telemetry: ${host} left ${refused} item(s) of the ${this.what} out: ${this.clean(part?.errorMessage)}`);
      return {};
    }
    const away = answer.status >= 500 || answer.status === 429 || answer.status === 408;
    // a tool for traces only (Jaeger) has no such address
    const hint = this.what === "metrics" && answer.status === 404 ? ". If it takes traces only, set OTEL_METRICS_EXPORTER=none" : "";
    const words = this.clean(said?.message ?? said?.error);
    const waitMs = waitOf(answer.headers["retry-after"], this.o.clock.now());
    return {
      trouble: { why: `${host} ${away ? "cannot take" : "refuses"} the ${this.what}: ${answer.status}${words ? ` ${words}` : ""}${hint}`, ...(UNREADABLE.has(answer.status) ? { unreadable: true } : {}), ...(away ? { away } : {}) },
      ...(waitMs !== undefined ? { waitMs } : {}),
    };
  }

  /** Their words, short, and never with the key in them. */
  private clean(said: unknown): string {
    let text = typeof said === "string" ? said : "";
    for (const v of Object.values(this.to.headers)) text = text.replaceAll(v, "[hidden]");
    return hideSecrets(text).replace(/\s+/g, " ").slice(0, 160);
  }
}

/** "30", or a date. */
function waitOf(header: string | undefined, now: number): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return ms > 0 ? ms : undefined;
}

/** How far one of the two has got. Runs that ended before `from` are done with, and so are the ones named in `told`. */
interface Place {
  from: string;
  told: string[];
}

/** What is remembered between two ticks, and between two processes. */
interface Memory {
  traces: Place;
  /** the last time something was taken */
  at?: string;
  /** the runs that are in `sums` */
  counted: Place;
  countedFrom: number;
  sums: Sums;
}

export interface Tick {
  /** runs told */
  sent: number;
  problem?: string;
}

export interface TelemetryOptions {
  config: TelemetryConfig;
  journal: JournalPort;
  clock: ClockPort;
  delivery?: DeliveryPort;
  budget?: BudgetPort;
  cells?: () => string[];
  /** `<instance>/out/telemetry.json` */
  memoryFile: string;
  log?: (line: string) => void;
}

const keyOf = (r: RunLine): string => hash(16, r.cell, r.runId, r.ts);

export class Telemetry {
  private readonly traces: Line | undefined;
  private readonly metrics: Line | undefined;
  private metricsAt = -Infinity;
  private busy = false;

  constructor(private readonly o: TelemetryOptions) {
    this.traces = o.config.traces && new Line("traces", o.config.traces, o);
    this.metrics = o.config.metrics && new Line("metrics", o.config.metrics, o);
  }

  /** When something was taken for the last time, for a person who asks. */
  static lastTaken(memoryFile: string): string | undefined {
    return loadJson<Partial<Memory>>(memoryFile, {}).at;
  }

  /** Where to begin on a machine that has never told anything. A place that is known is kept, unless `again`. */
  startAt(ms: number, again = false): void {
    const memory = this.read();
    if (memory && !again) return;
    const from = new Date(ms).toISOString();
    this.write(memory ? { ...memory, traces: { from, told: [] } } : { ...this.nothing(), traces: { from, told: [] }, counted: { from, told: [] } });
  }

  private nothing(): Memory {
    return { traces: { from: "", told: [] }, counted: { from: "", told: [] }, countedFrom: this.o.clock.now(), sums: {} };
  }

  private read(): Memory | undefined {
    const m = loadJson<Partial<Memory>>(this.o.memoryFile, {});
    return m.traces ? { ...this.nothing(), ...m, traces: m.traces } : undefined;
  }

  private write(m: Memory): void {
    saveJson(this.o.memoryFile, m);
  }

  /** Tell what is new. Never throws: whoever calls it has other work to do. */
  async tick(): Promise<Tick> {
    if (this.busy) return { sent: 0 };
    this.busy = true;
    let release: (() => void) | undefined;
    try {
      mkdirSync(dirname(this.o.memoryFile), { recursive: true });
      release = takeLock(`${this.o.memoryFile}.lock`);
      if (!release) return { sent: 0, problem: "another process is telling it right now" };
      const memory = this.read() ?? this.nothing();
      const sent = await this.tellTraces(memory);
      await this.tellMetrics(memory);
      this.tellPerson();
      const problem = this.traces?.trouble?.why ?? this.metrics?.trouble?.why;
      return { sent, ...(problem !== undefined ? { problem } : {}) };
    } catch (e) {
      return { sent: 0, problem: hideSecrets(e instanceof Error ? e.message : String(e)) };
    } finally {
      release?.();
      this.busy = false;
    }
  }

  private async tellTraces(memory: Memory): Promise<number> {
    if (!this.traces || this.traces.waits) return 0;
    const { notes, resource } = this.o.config;
    let sent = 0;
    const runs = this.newRuns(memory.traces);
    for (let i = 0; i < runs.length && i < BATCH * BATCHES_A_TICK; i += BATCH) {
      const batch = runs.slice(i, i + BATCH);
      const spans = batch.flatMap((r) => {
        const steps = this.stepsOf(r);
        return [runSpan(r, steps, notes), ...steps.map((e) => stepSpan(r, e, notes))];
      });
      const taken = await this.traces.post({ resourceSpans: [{ resource: { attributes: attributes(resource) }, scopeSpans: [{ scope: this.scope(), spans }] }] });
      if (taken) sent += batch.length;
      else if (this.traces.trouble!.unreadable) this.o.log?.(`telemetry: ${batch.length} run(s) were left out, because ${this.traces.trouble!.why}`);
      else break;
      this.moveOn(memory.traces, batch);
      if (taken) memory.at = new Date(this.o.clock.now()).toISOString();
      this.write(memory);
      if (!taken) break;
    }
    return sent;
  }

  /** Once a minute the sums and how things stand. The sums only grow, so one that was not taken is not missed. */
  private async tellMetrics(memory: Memory): Promise<void> {
    const now = this.o.clock.now();
    if (!this.metrics || this.metrics.waits || now - this.metricsAt < METRICS_EVERY_MS) return;
    const runs = this.newRuns(memory.counted);
    for (const r of runs) count(memory.sums, r, this.stepsOf(r));
    if (runs.length) this.moveOn(memory.counted, runs);
    const metrics = [...sumMetrics(memory.sums, memory.countedFrom, now), ...this.gauges(now)];
    const taken = await this.metrics.post({ resourceMetrics: [{ resource: { attributes: attributes(this.o.config.resource) }, scopeMetrics: [{ scope: this.scope(), metrics }] }] });
    if (taken) {
      this.metricsAt = now;
      memory.at = new Date(now).toISOString();
    }
    this.write(memory);
  }

  private newRuns(place: Place): RunLine[] {
    const told = new Set(place.told);
    return runLines(this.o.journal, place.from ? { since: place.from } : {}).filter((r) => !told.has(keyOf(r)));
  }

  private moveOn(place: Place, runs: RunLine[]): void {
    const from = new Date(Date.parse(runs.at(-1)!.ts) - LATE_MS).toISOString();
    if (from > place.from) place.from = from;
    const still = new Set(runLines(this.o.journal, { since: place.from }).map(keyOf));
    place.told = [...place.told, ...runs.map(keyOf)].filter((k) => still.has(k));
  }

  /** The steps of a run, with those of an earlier try it goes on from: that is where its paid answers are. */
  private stepsOf(r: RunLine): StepEvent[] {
    const began = Date.parse(r.ts) - r.ms;
    const from = (ms: number): StepEvent[] => this.o.journal.read({ cell: r.cell, since: new Date(ms).toISOString() }).filter((e) => e.runId === r.runId && e.ts <= r.ts);
    const steps = from(began);
    return (steps.some((e) => e.resumed) ? from(began - OLDEST_STEP_MS) : steps).filter((e) => !e.resumed);
  }

  /** How things stand right now. */
  private gauges(now: number): unknown[] {
    const { delivery, budget, journal } = this.o;
    const cells = this.o.cells?.() ?? [];
    const at = { timeUnixNano: nano(now) };
    const gauge = (name: string, unit: string, dataPoints: unknown[]): unknown[] => (dataPoints.length ? [{ name, unit, gauge: { dataPoints } }] : []);
    const perCell = (name: string, of: (cell: string) => number): unknown[] => gauge(name, "{message}", cells.map((c) => ({ attributes: attributes({ "gen_ai.agent.name": c }), ...at, asInt: String(of(c)) })));
    const dollars = (name: string, n: number): unknown[] => gauge(name, "USD", [{ ...at, asDouble: n }]);
    const waiting = humanInbox(journal, new Date(now - 90 * 86_400_000).toISOString()).length;
    return [
      ...(delivery ? [...perCell("stem_cell.queue.depth", (c) => delivery.depth(c)), ...perCell("stem_cell.queue.dead", (c) => delivery.deadCount(c))] : []),
      ...gauge("stem_cell.waiting_for_human", "{run}", [{ ...at, asInt: String(waiting) }]),
      ...(budget ? [...dollars("stem_cell.budget.limit", budget.limit()), ...dollars("stem_cell.budget.spent", budget.spent()), ...dollars("stem_cell.budget.remaining", budget.remaining())] : []),
    ];
  }

  private scope(): unknown {
    return { name: "stem-cell", version: this.o.config.resource["service.version"] };
  }

  /** The owner hears once that something is wrong, and once that it is over. */
  private tellPerson(): void {
    const lines = [this.traces, this.metrics].filter((l) => l !== undefined);
    const wrong = lines.find((l) => l.needsPerson);
    const standing = this.o.journal.read({ cell: TELEMETRY, limit: 1 }).at(-1)?.status === "needs_human";
    if (wrong && !standing) this.note("needs_human", `telemetry is not taken: ${wrong.trouble!.why}`);
    if (standing && lines.every((l) => !l.trouble)) this.note("ok", "telemetry is taken again");
  }

  private note(status: "ok" | "needs_human", note: string): void {
    this.o.journal.append({ runId: `${TELEMETRY}:${this.o.clock.now()}`, cell: TELEMETRY, step: TELEMETRY, executor: "code", ms: 0, outputHash: "", status, note: note.slice(0, 200) });
  }
}
