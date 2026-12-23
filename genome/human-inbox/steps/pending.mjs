// step "pending" — keep the store of hanging decisions true, and say what changed.
//
// What can arrive here is told apart by the envelope, never by guessing:
//
//   a decision was ASKED FOR   `task.human.decision_requested` on the wire → a new card, and a question at the
//                              owner's place when there is one (config `askAt`)
//   a person ANSWERED one      a POST to /decide, which is an invoke route, so it comes through the
//                              queue like everything else (LAYERS R1 — there is no private door); or a button
//                              pressed under the question, `task.comms.answered`
//   it STILL WAITS             the note this worker sent itself for the next day, and one for the deadline
//   nothing in particular      a render, a snapshot, the watch interval → still expire what is past due
//
// A deadline that is only checked when somebody happens to look is not a deadline. Until 2026-12-23 it was that way,
// because nothing could wait on the wire; now each decision has its note, and a look only comes earlier.
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { already, meant, question } from "./ask.mjs";
import { addDecision, correct, decide, decisionFrom, expire } from "./decisions.mjs";
import { writeJsonAtomic } from "./json-file.mjs";

/**
 * A verdict from the nurse, turned into a question for a person.
 *
 * THE SELF-HEALING LOOP, and the reason this cell is in the middle of it. The nurse finds a wire that
 * will never carry anything; cell-smith can forge the missing producer; and between them stands a
 * human, on purpose. `subject.emitOn` names the OPTION whose choice becomes work and the TYPE that work
 * is announced as — a type, never a recipient (LAYERS R3), and one this cell must declare in produces[]
 * or layer 2 refuses it.
 *
 * So the imperative — `task.cell.build_requested`, which makes somebody write code — can
 * enter only here, only after somebody chose it. That is the visa, and it is structural rather than
 * procedural: there is no path from a verdict to a forge that does not pass through a person.
 */
function decisionFromVerdict(input, type) {
  if (type !== "task.ops.wiring_broken") return undefined;
  const { cell, type: broken } = input ?? {};
  if (!cell || !broken) return undefined;
  return {
    id: `wiring:${cell}:${broken}`,
    title: `«${cell}» ждёт ${broken}, и это никто не отправляет`,
    detail:
      `Композиция — это produces[] ∩ consumes[]. Пока никакая клетка не объявляет ${broken}, «${cell}» не запустится ни разу.\n\n` +
      `forge — попросить cell-smith выковать недостающего отправителя (черновик всё равно читает человек перед принятием).\n` +
      `retire — провод не нужен: снять его с «${cell}» руками.\n` +
      `leave — так и задумано, пока подождём.`,
    options: ["forge", "retire", "leave"],
    askedBy: "nurse",
    subject: {
      kind: "wiring",
      cell,
      type: broken,
      // Choosing `forge` is what authorises work, and this is the whole visa in one field.
      emitOn: { option: "forge", type: "task.cell.build_requested" },
    },
  };
}

export const storePath = (paths) => join(paths.cellOut, "decisions.json");

/** The decisions on disk, or undefined when the file is there and is not a list of them. */
function parseStore(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readStore(path) {
  return existsSync(path) ? (parseStore(path) ?? []) : [];
}

/**
 * Read the store, and when it is unreadable move it aside before anything overwrites it.
 *
 * A corrupt store must not take the page down — a person still needs to see what is stuck. But this step
 * writes the file on every run, so starting from an empty list in place would erase every hanging decision
 * with nobody told. The old file is kept, and as long as it lies there the page and the output say so:
 * the page is redrawn every few seconds, and a warning shown once is a warning nobody saw.
 */
export function openStore(path, nowMs) {
  let store = [];
  if (existsSync(path)) {
    const parsed = parseStore(path);
    if (parsed) store = parsed;
    else renameSync(path, `${path}.corrupt-${nowMs}`);
  }
  const prefix = `${basename(path)}.corrupt-`;
  const aside = existsSync(dirname(path)) ? readdirSync(dirname(path)).filter((f) => f.startsWith(prefix)) : [];
  if (aside.length === 0) return { store };
  return { store, lost: `the decision store could not be read, so decisions hanging before that are NOT shown here. The old file was kept: ${aside.join(", ")}. Repair it into ${basename(path)}, or delete it to drop this warning` };
}

const HOUR = 3_600_000;
const DEFAULT_REMIND_HOURS = 24;

/** A message that goes on with the story of whoever asked, and not with that of the press or the note that woke us. */
const inStory = (d, m) => ({ ...m, ...(d.trace ? { trace: d.trace } : {}) });

const askThere = (d, why, cfg) =>
  cfg.askAt ? [inStory(d, { type: "task.comms.send_requested", payload: question(d, why, cfg), idempotency_key: `${why}:${d.id}` })] : [];

/** Two notes to itself: ask again after a day, and the deadline. */
function notesFor(d, nowMs, cfg) {
  const remindMs = Number(cfg.remindHours ?? DEFAULT_REMIND_HOURS) * HOUR;
  const dueMs = Math.max(1000, Date.parse(d.dueAt) - nowMs);
  const note = (why, after_ms) => inStory(d, { type: "task.human.decision_waits", payload: { id: d.id, why }, idempotency_key: `waits:${why}:${d.id}`, after_ms });
  return [...(remindMs > 0 && remindMs < dueMs ? [note("remind", remindMs)] : []), note("due", dueMs)];
}

export default async function pending(ctx, nowMs = Date.now()) {
  const path = storePath(ctx.paths);
  const cfg = ctx.config ?? {};
  const opened = openStore(path, nowMs);
  let store = opened.store;
  const emit = [];
  const notes = opened.lost ? [opened.lost] : [];

  // 1 · a new decision was asked for — directly, or as a verdict this cell knows how to phrase
  const asked = ctx.input?.decisionRequest ?? decisionFromVerdict(ctx.input, ctx.type) ?? (ctx.input?.options ? ctx.input : undefined);
  if (asked) {
    const { decision, problems } = decisionFrom(asked, nowMs, { owner: cfg.defaultOwner, dueHours: cfg.defaultDueHours });
    if (problems.length) {
      // A malformed request is the ASKER's bug and must be visible as one, not swallowed into an empty
      // page. It is not a failure of this cell, so the run stays ok and the note carries the reason.
      notes.push(`refused a decision request: ${problems.join("; ")}`);
    } else {
      const r = addDecision(store, { ...decision, ...(ctx.trace ? { trace: ctx.trace } : {}), ...(ctx.messageKey ? { askedIn: ctx.messageKey } : {}) });
      store = r.store;
      const kept = store.find((d) => d.id === decision.id);
      // the same message again: the card was written and the process died before the question went out
      if (r.added || (ctx.messageKey && kept.askedIn === ctx.messageKey)) emit.push(...askThere(kept, "first", cfg), ...notesFor(kept, nowMs, cfg));
      else notes.push(`${decision.id} was already waiting — a redelivery, not a second question`);
    }
  }

  // 2a · a person says the world went differently from what was decided. Not a re-vote: the decision keeps
  //      what was chosen and gains what actually happened, so the gap between them stays visible.
  const fix = ctx.input?.correct;
  if (fix && fix.id) {
    const r = correct(store, String(fix.id), String(fix.didInstead ?? ""), fix.who ?? cfg.defaultOwner ?? "unknown", nowMs, String(fix.why ?? ""));
    store = r.store;
    if (r.error) notes.push(r.error);
    if (r.corrected) notes.push(`${r.corrected.id}: decided ${r.corrected.chose}, actually ${r.corrected.didInstead}`);
  }

  // 2 · a person answered one, on the page or with a button
  const press = ctx.type === "task.comms.answered" ? meant(store, ctx.input.code) : undefined;
  const answer = press ? { id: press.d.id, chose: press.chose, who: ctx.input.who, text: ctx.input.text } : ctx.input?.decide;
  if (answer && answer.id) {
    const r = decide(store, String(answer.id), String(answer.chose ?? ""), answer.who ?? cfg.defaultOwner ?? "unknown", nowMs, ctx.messageKey, String(answer.text ?? ""));
    store = r.store;
    if (r.error) notes.push(r.error);
    // the page shows how it stands; a chat does not, and there the older copy of the question still has its buttons
    if (r.error && press?.d.state === "decided" && cfg.askAt) emit.push({ type: "task.comms.send_requested", payload: already(press.d, cfg), idempotency_key: `already:${ctx.messageKey}` });
    if (r.decided) {
      emit.push(inStory(r.decided, {
        type: "task.human.decided",
        payload: {
          id: r.decided.id,
          chose: r.decided.chose,
          ...(r.decided.text !== undefined ? { text: r.decided.text } : {}),
          decidedBy: r.decided.decidedBy,
          decidedAt: r.decided.decidedAt,
          title: r.decided.title,
          ...(r.decided.subject !== undefined ? { subject: r.decided.subject } : {}),
        },
        // the identity of the news is the decision, not the click: a double-submit is one answer
        idempotency_key: `decided:${r.decided.id}`,
      }));

      // THE VISA. The asker named an option and a type; only that option, chosen by a person, turns
      // into work. Anything else the person picked ends the matter here.
      const on = r.decided.subject?.emitOn;
      if (on && on.option === r.decided.chose && on.type) {
        emit.push(inStory(r.decided, {
          type: on.type,
          payload: { ...(r.decided.subject ?? {}), decidedBy: r.decided.decidedBy, decision: r.decided.id },
          idempotency_key: `${on.type}:${r.decided.id}`,
        }));
        notes.push(`${r.decided.decidedBy} authorised ${on.type} for ${r.decided.id}`);
      }
    }
  }

  // 3 · always: has anything run out of time
  const e = expire(store, nowMs);
  store = e.store;
  for (const d of e.turned) {
    emit.push(inStory(d, {
      type: "task.human.decision_overdue",
      // Overdue is NOT consent. Whoever consumes this may chase, escalate or give up — it may never
      // treat the silence as the answer, which is the difference between a deadline and a default.
      payload: { id: d.id, title: d.title, owner: d.owner, dueAt: d.dueAt, ...(d.subject !== undefined ? { subject: d.subject } : {}) },
      idempotency_key: `overdue:${d.id}`,
    }));
  }

  // 4 · the note about one that still waits. A machine that slept gets both at once, and then the deadline is the news
  if (ctx.type === "task.human.decision_waits") {
    const d = store.find((x) => x.id === ctx.input.id);
    const why = ctx.input.why === "due" ? "due" : "remind";
    if (d && d.state !== "decided" && (d.state === "overdue") === (why === "due")) emit.push(...askThere(d, why, cfg));
  }

  writeJsonAtomic(path, store);

  return {
    output: {
      decisions: store,
      ...(emit.length ? { emit } : {}),
      open: store.filter((d) => d.state === "open").length,
      overdue: store.filter((d) => d.state === "overdue").length,
      ...(notes.length ? { notes } : {}),
      ...(opened.lost ? { lost: opened.lost } : {}),
    },
    evidence: [path],
  };
}
