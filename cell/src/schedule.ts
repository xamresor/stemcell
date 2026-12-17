// The schedule — when an occasion happens, and nothing else.
//
// Three attempts at this, and the first two were the same mistake in different clothes:
//
//   1. one `task.ops.tick` that everybody consumes. A type meaning "something happened somewhere", so any
//      cell wanting any schedule listened to it — and ONE envelope woke eight cells, including a Telegram
//      poll. There was no way to tick only the janitor, and adding a flag that named a recipient would have
//      killed the contact rule.
//   2. ticks typed by CADENCE (`task.ops.tick.hour`). Rejected: a cadence is a fact about a DEPLOYMENT, so
//      putting it in `consumes[]` bakes a schedule into a signed, pinned cartridge — the same mistake as a
//      port in a manifest, for the third time. And a type is supposed to name WHAT happened, never how often.
//
// So types name OCCASIONS — `task.ops.retention_due`, `task.comms.poll_due`, `task.ops.sweep_due` — and the
// schedule, which is this file's business, maps a time to an occasion. A cell declares what it wants to be
// told; the machine decides how often. Nobody names a recipient, and the contact rule delivers as usual.
//
// Idempotency is the pulse's, not ours: every emission is keyed by its time bucket, so calling `due` every
// minute for a daily occasion enqueues the same key 1440 times and the wire accepts one. That is why there
// is no state file here — a scheduler that remembers is a scheduler that can forget.
import { join } from "node:path";
import { loadJson } from "@stem-cell/medium";
import type { Period } from "./pulse.js";

export interface ScheduleEntry {
  /** the occasion to put on the wire — a type some manifest consumes, or nothing happens and it says so */
  emit: string;
  /** how often it comes round. The bucket is what makes a repeat harmless. */
  every: Period;
  /** for `day` and `week`: the hour (0–23) it is due at, in the instance's local time */
  atHour?: number;
  /**
   * A window of the day, `[from, to)` in whole hours (0–24), in which the entry is due at all — so one
   * occasion can come round every 5 minutes by day and every 30 at night, as several entries with windows
   * that do not overlap. `from > to` wraps past midnight (23 → 7). Only for periods shorter than a day.
   */
  fromHour?: number;
  toHour?: number;
  /** the IANA zone `atHour` and the window are read in (e.g. "Europe/Riga"); default — the instance's local time */
  tz?: string;
  /** a note for whoever reads this file next; ignored by the machine */
  why?: string;
}

export interface Schedule {
  entries: ScheduleEntry[];
}

const PERIODS: Period[] = ["minute", "five", "quarter", "half", "hour", "day", "week", "none"];
const SUB_DAY: Period[] = ["minute", "five", "quarter", "half", "hour"];

/** the hour of the day at this moment, in `tz` when given, else in the process's local time */
export function hourIn(nowMs: number, tz?: string): number {
  if (!tz) return new Date(nowMs).getHours();
  const h = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz }).format(new Date(nowMs));
  return Number(h) % 24;
}

function inWindow(hour: number, from: number, to: number): boolean {
  if (from === to) return true; // a window of the whole day, said the long way
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

export function validateSchedule(raw: unknown): { schedule: Schedule; problems: string[] } {
  const problems: string[] = [];
  const entries: ScheduleEntry[] = [];
  const list = (raw as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(list)) {
    return { schedule: { entries: [] }, problems: ["schedule: expected { entries: [...] }"] };
  }
  for (const [i, e] of list.entries()) {
    const at = `entries[${i}]`;
    const entry = e as Partial<ScheduleEntry>;
    if (!entry.emit || typeof entry.emit !== "string") {
      problems.push(`${at}.emit: an occasion type is required`);
      continue;
    }
    if (!entry.every || !PERIODS.includes(entry.every)) {
      problems.push(`${at}.every: one of ${PERIODS.join(" | ")}`);
      continue;
    }
    if (entry.atHour !== undefined && (!Number.isInteger(entry.atHour) || entry.atHour < 0 || entry.atHour > 23)) {
      problems.push(`${at}.atHour: an hour of the day, 0–23`);
      continue;
    }
    if (entry.atHour !== undefined && entry.every !== "day" && entry.every !== "week") {
      problems.push(`${at}.atHour: only meaningful for every = day | week`);
      continue;
    }
    const hasFrom = entry.fromHour !== undefined;
    const hasTo = entry.toHour !== undefined;
    if (hasFrom !== hasTo) {
      problems.push(`${at}: fromHour and toHour come together`);
      continue;
    }
    if (hasFrom) {
      const ok = (h: unknown) => Number.isInteger(h) && (h as number) >= 0 && (h as number) <= 24;
      if (!ok(entry.fromHour) || !ok(entry.toHour)) {
        problems.push(`${at}.fromHour/toHour: whole hours, 0–24`);
        continue;
      }
      if (!SUB_DAY.includes(entry.every)) {
        problems.push(`${at}.fromHour/toHour: only meaningful for every = ${SUB_DAY.join(" | ")}`);
        continue;
      }
    }
    if (entry.tz !== undefined) {
      try {
        hourIn(0, entry.tz);
      } catch {
        problems.push(`${at}.tz: not a time zone this machine knows: ${String(entry.tz)}`);
        continue;
      }
    }
    entries.push({
      emit: entry.emit,
      every: entry.every,
      ...(entry.atHour !== undefined ? { atHour: entry.atHour } : {}),
      ...(hasFrom ? { fromHour: entry.fromHour, toHour: entry.toHour } : {}),
      ...(entry.tz !== undefined ? { tz: entry.tz } : {}),
      ...(entry.why !== undefined ? { why: entry.why } : {}),
    });
  }
  return { schedule: { entries }, problems };
}

/**
 * Which occasions are due at this moment.
 *
 * Two things can hold an entry back, both about the hour: `atHour` (a daily occasion set for 03:00 is due
 * during the 03:00 hour and not at 14:00) and the window `fromHour`–`toHour`. Everything else is due every
 * time it is asked, because the bucket key is what stops a repeat from becoming a second run — and being
 * asked more often than necessary is cheap, while missing an occasion is not.
 */
export function dueNow(schedule: Schedule, nowMs: number): ScheduleEntry[] {
  return schedule.entries.filter((e) => {
    const hour = hourIn(nowMs, e.tz);
    if (e.atHour !== undefined && e.atHour !== hour) return false;
    if (e.fromHour !== undefined && e.toHour !== undefined && !inWindow(hour, e.fromHour, e.toHour)) return false;
    return true;
  });
}

/**
 * What this instance announces on a TIMER, as a set of types.
 *
 * Composition is `produces[] ∩ consumes[]` (invariant 3) — but a scheduled occasion is produced by
 * `config/schedule.json` and by no cell at all. Anything judging the wiring from manifests alone
 * concludes that every scheduled cell waits for a message nobody sends, which is how the nurse would
 * cry wolf about `task.ops.sweep_due`, the very type that wakes her.
 *
 * Both layers, same precedence as everywhere else: shipped first, then the target's own word.
 */
export function loadScheduledTypes(orgRoot: string, instanceRoot?: string): string[] {
  const raw = {
    ...loadJson<Record<string, unknown>>(join(orgRoot, "config", "schedule.json"), {}),
    ...loadJson<Record<string, unknown>>(join(instanceRoot ?? orgRoot, "out", "config", "schedule.json"), {}),
  };
  return [...new Set(validateSchedule(raw).schedule.entries.map((e) => e.emit))].sort();
}
