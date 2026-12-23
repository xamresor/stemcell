// One message: what has become of things, or what the owner has said to a question. One answer: what to ask, what to do.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { isSource, memoryFile, readMemory, writeMemory, type Habit, type Kept, type Memory } from "./memory.js";
import { canDo, fateOf, isSample, prove, type Miss, type Past, type Proof, type Rules, type Thing } from "./proof.js";
import { first, question, stopped } from "./words.js";

interface Settings {
  to?: string;
  proof?: number;
  agreeAt?: number;
  askAtOnce?: number;
  leftAfterDays?: number;
  language?: string;
}

interface Emit {
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
}

const DAY = 24 * 3_600_000;
const YEAR = 366 * DAY;
/** What has just been read is still being thought about. */
const AFTER_READING_MS = 45 * 60_000;
/** Two wrong ones of the last twenty, and a habit is the owner's again. */
const [WRONG, OF_LAST] = [2, 20];
const STATES = ["on", "watch", "never"] as const;
/** Nothing waits for this answer but the next question. */
const NO_HURRY_HOURS = 14 * 24;

export const rulesOf = (config: Record<string, unknown>, nowMs: number): Rules => {
  const { agreeAt = 0.9, leftAfterDays = 7 } = config as Settings;
  return { nowMs, agreeAt, leftAfterMs: leftAfterDays * DAY };
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** The things as they are now. What is older than a year is forgotten. */
function merge(m: Memory, items: Thing[], nowMs: number): void {
  for (const t of items) {
    if (typeof t.id !== "string" || !Array.isArray(t.kinds) || typeof t.at !== "string") continue;
    const before = m.things[t.id];
    m.things[t.id] = {
      ...t,
      ...(t.read ? { readAt: before?.readAt ?? iso(nowMs) } : {}),
      ...(before?.asked ? { asked: before.asked } : {}),
    };
  }
  for (const [id, t] of Object.entries(m.things)) if (nowMs - Date.parse(t.at) > YEAR) delete m.things[id];
}

/** How it has gone since the owner said yes: what it did, and the ones that were left for the owner to do. Oldest first. */
export function record(things: Kept[], kind: string, h: Habit, r: Rules): { wrong: Miss[]; looked: number } {
  const looked = things
    .filter((t) => t.kinds.includes(kind) && (t.asked ? t.asked.to === h.act && t.asked.at >= h.since : t.at >= h.since))
    .flatMap((t): (Miss | undefined)[] => {
      if (t.asked) return t.undone ? [{ title: t.title, did: t.place }] : t.ours ? [undefined] : []; // the owner was at it, so it never went
      const fate = isSample(t.id) ? fateOf(t, r) : undefined;
      return fate === undefined ? [] : [fate === h.act ? undefined : { title: t.title, did: fate }];
    })
    .slice(-OF_LAST);
  return { wrong: looked.filter((x) => x !== undefined), looked: looked.length };
}

/** The habits that are proven and not settled yet. Of several that say the same the widest is asked about: one question instead of five. */
export function offers(past: Past, habits: Record<string, Habit>, o: { proof: number; agreeAt: number }): Proof[] {
  const closed = (p: Proof): boolean => [p.kind, ...p.within].some((k) => {
    const h = habits[k];
    // after "not yet", or two mistakes, it has to have been right for a while again, and each time that takes twice as long
    return h !== undefined && (h.state !== "watch" || p.rightAt.filter((at) => at > h.since).length < o.proof * 2 ** h.times);
  });
  const good = past.proofs.filter((p) => canDo(p.act) && p.guessed >= o.proof && p.right / p.guessed >= o.agreeAt - 1e-9 && p.open.some((t) => !t.starred && !t.undone) && !closed(p));
  return good.filter((p) => !good.some((w) => p.within.includes(w.kind) && w.act === p.act)).sort((a, b) => b.perMonth - a.perMonth || (a.kind < b.kind ? -1 : 1));
}

/** What lies on the desk and may go now, and the habit that allows it. */
export function due(things: Kept[], past: Past, habits: Record<string, Habit>, r: Rules): { id: string; to: string; kind: string }[] {
  const readFirst = new Map(past.proofs.map((p) => [p.kind, p.readFirst]));
  return things.flatMap((t) => {
    if (t.place !== "inbox" || t.starred || t.answered || t.undone || t.asked || isSample(t.id)) return [];
    const kind = t.kinds.find((k) => habits[k]?.state === "on");
    if (!kind) return [];
    const { act } = habits[kind]!;
    if (past.habits.guess(t) !== act) return []; // something narrower has a mind of its own
    if ((readFirst.get(kind) ?? true) && !(t.readAt && r.nowMs - Date.parse(t.readAt) >= AFTER_READING_MS)) return [];
    return [{ id: t.id, to: act, kind }];
  });
}

export function learn(ctx: StepContext, nowMs: number): StepResult {
  const cfg = ctx.config as Settings;
  const { proof = 10, askAtOnce = 3, to = "owner", language } = cfg;
  const rules = rulesOf(ctx.config, nowMs);
  const said = ctx.type === "task.human.decided" ? (ctx.input.subject as { habit?: { source?: unknown; kind?: unknown; act?: unknown } } | undefined)?.habit : undefined;
  const source = said ? said.source : ctx.input.source;
  if (ctx.type === "task.human.decided" && !said) return { output: { emit: [] } }; // a decision about something else
  if (!isSource(source)) return { needsHuman: `whoever sent this names no source of its own: ${JSON.stringify(source)}` };

  const m = readMemory(ctx.paths.cellOut, source);
  const key = ctx.messageKey ?? ctx.runId;
  if (m.last?.key === key) return { output: m.last.output };

  if (said) {
    const kind = String(said.kind);
    const state = STATES.find((s) => s === ctx.input.chose);
    if (!state) return { needsHuman: `"${String(ctx.input.chose)}" is no answer to the question about ${kind}: ${STATES.join(", ")}` };
    const before = m.habits[kind];
    m.habits[kind] = { times: 0, ...before, act: String(said.act), state, since: iso(nowMs), by: String(ctx.input.decidedBy ?? "?"), lost: false };
  } else merge(m, Array.isArray(ctx.input.items) ? (ctx.input.items as Thing[]) : [], nowMs);

  const emit: Emit[] = [];
  const things = Object.values(m.things).sort((a, b) => (a.at < b.at ? -1 : 1));
  // while there is more to come, a habit may look like one only because the rest was not seen yet
  if (ctx.input.more !== true) {
    const past = prove(things, rules);
    for (const [kind, h] of Object.entries(m.habits)) {
      if (h.state !== "on") continue;
      const { wrong } = record(things, kind, h, rules);
      if (wrong.length < WRONG) continue;
      m.habits[kind] = { ...h, state: "watch", lost: true, since: iso(nowMs) };
      emit.push({ type: "task.comms.send_requested", payload: { to, text: stopped(kind, h.act, wrong.slice(-WRONG), language) }, idempotency_key: `stopped:${source}:${kind}:${h.since}` });
    }
    const go = due(things, past, m.habits, rules);
    for (const { id, to: place } of go) m.things[id]!.asked = { to: place, at: iso(nowMs) };
    // one message for each place: a folder that is gone stops its own letters only
    for (const place of new Set(go.map((g) => g.to))) {
      const there = go.filter((g) => g.to === place);
      const rule = [...new Set(there.map((g) => g.kind))].map((k) => `${k} → ${place}, a habit allowed by ${m.habits[k]!.by ?? "?"} on ${m.habits[k]!.since.slice(0, 10)}`).join("; ");
      emit.push({ type: "task.habits.do_requested", payload: { source, items: there.map(({ id, to: t }) => ({ id, to: t })), approved: { rule } }, idempotency_key: `do:${key}:${place}` });
    }

    const waiting = Object.values(m.habits).filter((h) => h.state === "asked").length;
    const ask = offers(past, m.habits, { proof, agreeAt: rules.agreeAt });
    if (!m.told) emit.push({ type: "task.comms.send_requested", payload: { to, text: first(past, ask.length, language) }, idempotency_key: `first:${source}` });
    m.told = true;
    for (const p of ask.slice(0, Math.max(0, askAtOnce - waiting))) {
      const before = m.habits[p.kind];
      const times = (before?.times ?? 0) + 1;
      m.habits[p.kind] = { state: "asked", act: p.act, since: iso(nowMs), times };
      const q = question(p, language, before && (before.lost ? "lost" : "again"));
      emit.push({
        type: "task.human.decision_requested",
        payload: { id: `habit:${source}:${times}:${p.kind}`, ...q, options: [...STATES], dueHours: NO_HURRY_HOURS, askedBy: ctx.cell, subject: { habit: { source, kind: p.kind, act: p.act } } },
        idempotency_key: `ask:${source}:${times}:${p.kind}`,
      });
    }
  }
  const output = { emit, things: things.length };
  m.last = { key, output };
  writeMemory(ctx.paths.cellOut, source, m);
  return { output, evidence: [memoryFile(ctx.paths.cellOut, source)] };
}

export default function step(ctx: StepContext): StepResult {
  return learn(ctx, Date.now());
}
