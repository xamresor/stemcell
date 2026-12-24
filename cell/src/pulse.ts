// The organism's clock — and the point is that there isn't one.
//
// A tick is an ORDINARY envelope. Nothing schedules anything, no cell holds a timer, and there is no
// scheduler component to go wrong: systemd, cron or a human puts an envelope on the wire, and the
// contact rule delivers it to whoever consumes that type. Which means the pulse cannot become a
// central orchestrator by accident, because it is not a thing — it is a message.
//
// The one real design decision is idempotency. A timer that fires twice, a machine that wakes from
// suspend and catches up, a human who runs the command again — all of these must produce ONE run.
// So a tick's idempotency key is its UTC time bucket: two ticks inside the same minute, hour, day or
// week are the same tick, and the wire dedupes the second one without anybody checking.
import { HIGH } from "./trust.js";
import { makeEnvelope, payloadOf, sourceOf, type Envelope } from "./envelope.js";

export const PERIODS = ["minute", "five", "quarter", "half", "hour", "day", "week", "none"] as const;
export type Period = (typeof PERIODS)[number];

/**
 * The bucket a moment falls in, in UTC. Local time is deliberately not an option: a tick that means
 * something different in March than in November is a bug waiting for a clock change.
 */
export function bucketKey(period: Period, nowMs: number): string {
  const d = new Date(nowMs);
  const iso = d.toISOString();
  switch (period) {
    case "minute":
      return iso.slice(0, 16); // YYYY-MM-DDTHH:MM
    case "quarter":
      // fifteen minutes: a marketplace's window is the first hour or two, and an hour is too slow for that
      // while a minute would log into a mailbox sixty times an hour for nothing (2026-09-10)
      return `${iso.slice(0, 13)}:Q${Math.floor(d.getUTCMinutes() / 15)}`; // YYYY-MM-DDTHH:Q0..Q3
    case "five":
      // five minutes: the GetaPro working-hours pace, decided by the owner 2026-11-03
      return `${iso.slice(0, 13)}:F${Math.floor(d.getUTCMinutes() / 5)}`; // YYYY-MM-DDTHH:F0..F11
    case "half":
      // thirty minutes: the same listings at night, when nobody bids and an answer waits for morning anyway
      return `${iso.slice(0, 13)}:H${Math.floor(d.getUTCMinutes() / 30)}`; // YYYY-MM-DDTHH:H0..H1
    case "hour":
      return iso.slice(0, 13); // YYYY-MM-DDTHH
    case "day":
      return iso.slice(0, 10); // YYYY-MM-DD
    case "week": {
      // ISO week, so "weekly" means the same seven days everywhere
      const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
      const dayNum = (t.getUTCDay() + 6) % 7; // Monday = 0
      t.setUTCDate(t.getUTCDate() - dayNum + 3); // the Thursday of this week decides the year
      const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
      const week = 1 + Math.round((t.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
      return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
    }
    case "none":
      return String(nowMs); // every call is its own bucket — for a deliberately repeatable trigger
  }
}

/** The key of a tick, `<type>:<bucket>`, and perhaps the number of the attempt after it. */
const TICK_KEY = /^(task\.[\w.-]+):(?:\d{4}-(?:W\d\d|\d\d-\d\d(?:T\d\d(?::(?:\d\d|[QFH]\d{1,2}))?)?)|\d{13})(?::\d+)?$/;

/** What the clock has asked for in this run, without the hour. Undefined: the run was not the clock's. */
export const occasionOf = (runId: string): string | undefined => TICK_KEY.exec(runId)?.[1];

const MINUTE_MS = 60_000;
const LENGTH_MS: Partial<Record<string, number>> = {
  minute: MINUTE_MS, five: 5 * MINUTE_MS, quarter: 15 * MINUTE_MS, half: 30 * MINUTE_MS,
  hour: 60 * MINUTE_MS, day: 24 * 60 * MINUTE_MS, week: 7 * 24 * 60 * MINUTE_MS,
};

/** An occasion that the clock has made, and nobody's message. */
export const isTick = (env: Envelope): boolean => ["pulse", "schedule"].includes(sourceOf(env)) && typeof payloadOf(env).bucket === "string";

/**
 * Is this an occasion whose turn has passed, because the next one of its kind has come? A worker that was
 * switched off or over its limit all day owes nobody the 1440 minute ticks it slept through.
 */
export function isPastTick(env: Envelope, nowMs: number): boolean {
  const length = LENGTH_MS[String(payloadOf(env).period)];
  const sentAt = Date.parse(env.status.timestamp ?? "");
  return isTick(env) && length !== undefined && nowMs - sentAt >= length;
}

export interface MakeTick {
  type: string;
  period: Period;
  nowMs: number;
  payload?: Record<string, unknown>;
  source?: string;
  trace?: string;
}

/** A tick, which is just an envelope whose idempotency key is a moment rounded down. */
export function makeTick(t: MakeTick): Envelope {
  const bucket = bucketKey(t.period, t.nowMs);
  return makeEnvelope({
    type: t.type,
    payload: { bucket, period: t.period, date: new Date(t.nowMs).toISOString().slice(0, 10), ...(t.payload ?? {}) },
    source: t.source ?? "pulse",
    idempotencyKey: `${t.type}:${bucket}`,
    // the engine wrote every word of a bare tick; a payload handed in from outside is not vouched for
    ...(t.payload === undefined ? { trust: HIGH } : {}),
    ...(t.trace !== undefined ? { trace: t.trace } : {}),
    now: () => t.nowMs,
  });
}
