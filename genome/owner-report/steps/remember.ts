// The questions that wait for a person, and whether it is time for a report.
//
// The questions are remembered here because the ones who ask and the one who hears the answer are other workers, and
// nobody opens another worker's files. What was asked before this worker was switched on is not known to it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";

export interface Question {
  id: string;
  title: string;
  at: string;
  /** when its deadline passed without an answer */
  missed?: string;
}

export interface Memory {
  questions: Question[];
  /** the report that was written last */
  last?: { key: string; since: string; until: string };
}

const DAY = 24 * 3_600_000;
/** After a longer silence the rest is history, and a letter cannot tell it. */
const MOST_DAYS = 31;

export const memoryFile = (cellOut: string): string => join(cellOut, "memory.json");

export function readMemory(cellOut: string): Memory {
  const file = memoryFile(cellOut);
  const kept = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Memory>) : {};
  return { ...kept, questions: kept.questions ?? [] };
}

export function writeMemory(cellOut: string, m: Memory): void {
  const file = memoryFile(cellOut);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(m, null, 2));
  renameSync(`${file}.tmp`, file);
}

/** Monday of the week that this day belongs to. */
function mondayOf(day: string): string {
  const at = new Date(`${day}T12:00:00Z`);
  at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7));
  return at.toISOString().slice(0, 10);
}

/** From when to tell, or undefined: this week, or this day, has had its report. */
export function dueSince(last: Memory["last"], o: { key: string; nowMs: number; every: string; timezone: string }): string | undefined {
  if (last?.key === o.key) return last.since; // the same message again: its letter may not have left
  const day = (ms: number): string => new Intl.DateTimeFormat("en-CA", { timeZone: o.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  const span = (ms: number): string => (o.every === "day" ? day(ms) : mondayOf(day(ms)));
  if (last && span(Date.parse(last.until)) === span(o.nowMs)) return undefined;
  const from = last ? Date.parse(last.until) : o.nowMs - (o.every === "day" ? 1 : 7) * DAY;
  return new Date(Math.max(from, o.nowMs - MOST_DAYS * DAY)).toISOString();
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** What has become of the questions after this message. */
export function heard(questions: Question[], type: string, input: Record<string, unknown>, at: string): Question[] {
  const about = (input.decisionRequest ?? input) as { id?: unknown; title?: unknown };
  const id = text(about.id);
  if (!id) return questions;
  if (type === "task.human.decided") return questions.filter((q) => q.id !== id);
  if (type === "task.human.decision_overdue") return questions.map((q) => (q.id === id && !q.missed ? { ...q, missed: at } : q));
  return questions.some((q) => q.id === id) ? questions : [...questions, { id, title: text(about.title), at }];
}

export default function remember(ctx: StepContext, nowMs = Date.now()): StepResult {
  const m = readMemory(ctx.paths.cellOut);
  if (ctx.type !== "task.ops.report_due") {
    const questions = heard(m.questions, ctx.type, ctx.input, new Date(nowMs).toISOString());
    writeMemory(ctx.paths.cellOut, { ...m, questions });
    return { output: { due: 0, waiting: questions.length }, evidence: [memoryFile(ctx.paths.cellOut)] };
  }
  const { every = "week", timezone = "UTC" } = ctx.config as { every?: string; timezone?: string };
  const since = dueSince(m.last, { key: ctx.messageKey ?? ctx.runId, nowMs, every, timezone });
  return { output: since === undefined ? { due: 0 } : { due: 1, since } };
}
