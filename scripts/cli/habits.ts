// `habits`: what the apprentice (genome/apprentice) has seen its owner do, which of it it could take over, and what it
// does by now. `habits mail` shows it a mailbox; the rest it asks by itself, and here the same can be said by hand.
import { loadLayeredConfig } from "../../cell/src/config.js";
import type { Medium } from "@stem-cell/medium";
import { record, rulesOf } from "../../genome/apprentice/steps/learn.js";
import { readMemory, sourcesOf, type Habit, type Kept, type Memory } from "../../genome/apprentice/steps/memory.js";
import { canDo, prove, type Past, type Proof } from "../../genome/apprentice/steps/proof.js";
import type { Args } from "./args.js";
import { INSTANCE, ROOT, isOn, open, rootOf } from "./context.js";
import { ended, forgetForeign, goIntoJail, startWorkers, wantsJail } from "./own-process.js";
import { switchOn, tellTheRunning, turnOn } from "./switch.js";

const [HEAD, EYES, INBOX] = ["apprentice", "mail-habits", "human-inbox"] as const;
const CELL_OUT = `${INSTANCE}/out/cells/${HEAD}`;
const USAGE = `stem-cell habits                              what it has seen, and which of your habits it could take over
  stem-cell habits mail                       shows it a mailbox: it looks, and changes nothing before you say yes
  stem-cell habits on|watch|never <kind>      says it without waiting for the question; a number of the list will do`;

const WHO = "the owner (terminal)";

const settings = (): Record<string, unknown> => loadLayeredConfig(ROOT, rootOf(HEAD), {}, { cellName: HEAD, instanceRoot: INSTANCE });
const place = (act: string): string => (act.startsWith("folder:") ? `"${act.slice(7)}"` : act);

interface Row {
  source: string;
  kind: string;
  act: string;
  habit?: Habit;
  proof?: Proof;
}

/** What it does, what it asks about, what it could do; then what it was told to wait with, and what it may never do. */
function rowsOf(source: string, m: Memory, past: Past, cfg: Record<string, unknown>): Row[] {
  const { proof = 10, agreeAt = 0.9 } = cfg as { proof?: number; agreeAt?: number };
  const proofs = new Map(past.proofs.map((p) => [p.kind, p]));
  const good = past.proofs.filter((p) => canDo(p.act) && p.guessed >= proof && p.right / p.guessed >= agreeAt - 1e-9 && ![p.kind, ...p.within].some((k) => m.habits[k]));
  const could = good.filter((p) => !good.some((w) => p.within.includes(w.kind) && w.act === p.act)).sort((a, b) => b.perMonth - a.perMonth);
  const told = Object.entries(m.habits).map(([kind, habit]): Row => ({ source, kind, act: habit.act, habit, ...(proofs.has(kind) ? { proof: proofs.get(kind)! } : {}) }));
  const of = (state: Habit["state"]): Row[] => told.filter((r) => r.habit!.state === state);
  return [...of("on"), ...of("asked"), ...could.map((p): Row => ({ source, kind: p.kind, act: p.act, proof: p })), ...of("watch"), ...of("never")];
}

const all = (): { source: string; memory: Memory; things: Kept[]; past: Past; rows: Row[] }[] =>
  sourcesOf(CELL_OUT).map((source) => {
    const [memory, cfg] = [readMemory(CELL_OUT, source), settings()];
    const things = Object.values(memory.things).sort((a, b) => (a.at < b.at ? -1 : 1));
    const past = prove(things, rulesOf(cfg, Date.now()));
    return { source, memory, things, past, rows: rowsOf(source, memory, past, cfg) };
  });

function inWords(r: Row, things: Kept[]): string {
  const said = r.proof ? `foretold ${r.proof.right} of ${r.proof.guessed} right${r.proof.readFirst ? ", after you have read them" : ""}` : "";
  const { habit } = r;
  if (!habit) return `could do it · ${said}${r.proof!.open.length ? "" : " · none of them lies in the inbox, so it does not ask"}`;
  if (habit.state === "on") {
    const { wrong } = record(things, r.kind, habit, rulesOf(settings(), Date.now()));
    const done = things.filter((t) => t.asked && t.asked.at >= habit.since && t.kinds.includes(r.kind) && (t.ours || t.undone)).length;
    return `does it since ${habit.since.slice(0, 10)} · ${done} put away, ${wrong.length} of the last ones wrong`;
  }
  const how = { asked: "asks you", watch: habit.lost ? "was wrong twice, watches again" : "watches on, as you said", never: "never, as you said" }[habit.state];
  return `${how}${said ? ` · ${said}` : ""}`;
}

function list(): number {
  const seen = all();
  if (!seen.length) {
    console.log(`nobody has shown it anything yet\n  ${USAGE}`);
    return 0;
  }
  let n = 0;
  for (const { source, past, rows, things } of seen) {
    console.log(`${source}: ${things.length} seen, and with ${past.settled} of them it is plain what you did. ${past.guessed} it could have put away for you, ${past.right} of these the way you did.`);
    const width = Math.max(0, ...rows.map((r) => `${r.kind} → ${place(r.act)}`.length));
    for (const r of rows) console.log(`  ${String(++n).padStart(2)}  ${`${r.kind} → ${place(r.act)}`.padEnd(width)}  ${inWords(r, things)}`);
  }
  const asleep = [HEAD, EYES].filter((w) => !isOn(w));
  if (asleep.length) console.log(`\n${asleep.join(" and ")} ${asleep.length > 1 ? "are" : "is"} off, so nothing new is seen: stem-cell on ${asleep[0]}`);
  return 0;
}

/** The answer goes the way of the button when a question waits, so that it does not go on waiting. */
async function say(m: Medium, chose: string, which: string): Promise<number> {
  const rows = all().flatMap((s) => s.rows);
  const row = rows.find((r) => r.kind === which) ?? (/^\d+$/.test(which) ? rows[Number(which) - 1] : undefined);
  if (!row) throw new Error(`it knows no habit "${which}": stem-cell habits shows them`);
  const { source, kind, act, habit } = row;
  if (habit?.state === "asked") await ended(startWorkers([INBOX], ["run", INBOX, "--json", JSON.stringify({ decide: { id: `habit:${source}:${habit.times}:${kind}`, chose, who: WHO } })]));
  else {
    if (wantsJail()) return goIntoJail([HEAD]);
    forgetForeign([HEAD]);
    const r = await (await open(HEAD, m)).invoke({ chose, decidedBy: WHO, subject: { habit: { source, kind, act } } }, { type: "task.human.decided", idempotencyKey: `cli:habits:${kind}:${Date.now()}` });
    if (r.status !== "ok") {
      console.log(`❌ ${r.error ?? r.status}`);
      return 1;
    }
  }
  await work(m, [HEAD, EYES]);
  return list();
}

/** Somebody who has just said yes wants to see it, and not to wait for the next turn of the queue. */
async function work(m: Medium, workers: string[], untilMs = Date.now() + 10 * 60_000): Promise<void> {
  while (Date.now() < untilMs) {
    const next = workers.find((w) => isOn(w) && m.delivery.ready().includes(w));
    if (next) {
      if ((await ended(startWorkers([next], ["pump", next, "--max", "5"]))) !== 0) return;
      continue;
    }
    const soon = workers.map((w) => m.delivery.waiting(w).nextMs).filter((ms) => ms !== undefined && ms - Date.now() < 3000);
    if (!soon.length) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Shows it a mailbox, and then what it has understood. */
export async function watchMail(m: Medium, allow: string[] = []): Promise<number> {
  if (!isOn(EYES) && !(await turnOn(EYES, m, { allow }))) return 1;
  for (const w of [HEAD, INBOX]) {
    const red = isOn(w) ? [] : await switchOn(w, m);
    if (red.length) {
      console.log(`❌ ${w} would not work here: ${red.map((p) => p.label).join(", ")}`);
      return 1;
    }
  }
  tellTheRunning();
  console.log("· it looks where your letters lie. Nothing is moved, and no text is read");
  await ended(startWorkers([EYES], ["run", EYES]));
  if (!m.delivery.ready().includes(HEAD)) return 1; // it has said itself why it saw nothing
  await work(m, [EYES, HEAD, INBOX]);
  console.log("");
  list();
  console.log("\nWhat it asks you waits here: stem-cell inbox, or in your chat (stem-cell place add owner telegram)");
  return 0;
}

export async function habits(m: Medium, args: Args): Promise<number> {
  const [what, ...rest] = args.names;
  if (what === undefined) return list();
  if (what === "mail") return watchMail(m, args.list("allow"));
  if (!["on", "watch", "never"].includes(what) || !rest.length) throw new Error(USAGE);
  return say(m, what, rest.join(" "));
}
