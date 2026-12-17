// step "pending" — keep the store of hanging decisions true, and say what changed.
//
// Three things can arrive here and they are told apart by the envelope, never by guessing:
//
//   a decision was ASKED FOR   `task.human.decision_requested` on the wire → a new card
//   a person ANSWERED one      a POST to /decide, which is an invoke route, so it comes through the
//                              queue like everything else (LAYERS R1 — there is no private door)
//   nothing in particular      a render, a snapshot, the watch interval → still expire what is past due
//
// The last one matters most. A deadline that is only checked when somebody happens to interact is not a
// deadline; the page is opened often enough that this is the cheapest honest place to notice.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addDecision, correct, decide, decisionFrom, expire } from "./decisions.mjs";

/**
 * A verdict from the nurse, turned into a question for a person.
 *
 * THE SELF-HEALING LOOP, and the reason this cell is in the middle of it. The nurse finds a wire that
 * will never carry anything; cell-smith can forge the missing producer; and between them stands a
 * human, on purpose. `subject.emitOn` names the OPTION whose choice becomes work and the TYPE that work
 * is announced as — a type, never a recipient (LAYERS R3), and one this cell must declare in produces[]
 * or layer 2 refuses it.
 *
 * So the imperative — `task.cell.build_requested`, the only `_requested` type in the organism — can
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

export function readStore(path) {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // A corrupt store must not take the page down — a person still needs to see what is stuck. It is
    // loud in the output rather than silent, because losing decisions is not a nothing.
    return [];
  }
}

export default async function pending(ctx) {
  const path = storePath(ctx.paths);
  const nowMs = Date.now();
  const cfg = ctx.config ?? {};
  let store = readStore(path);
  const emit = [];
  const notes = [];

  // 1 · a new decision was asked for — directly, or as a verdict this cell knows how to phrase
  const asked = ctx.input?.decisionRequest ?? decisionFromVerdict(ctx.input, ctx.type) ?? (ctx.input?.options ? ctx.input : undefined);
  if (asked) {
    const { decision, problems } = decisionFrom(asked, nowMs, { owner: cfg.defaultOwner, dueHours: cfg.defaultDueHours });
    if (problems.length) {
      // A malformed request is the ASKER's bug and must be visible as one, not swallowed into an empty
      // page. It is not a failure of this cell, so the run stays ok and the note carries the reason.
      notes.push(`refused a decision request: ${problems.join("; ")}`);
    } else {
      const r = addDecision(store, decision);
      store = r.store;
      if (!r.added) notes.push(`${decision.id} was already waiting — a redelivery, not a second question`);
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

  // 2 · a person answered one
  const answer = ctx.input?.decide;
  if (answer && answer.id) {
    const r = decide(store, String(answer.id), String(answer.chose ?? ""), answer.who ?? cfg.defaultOwner ?? "unknown", nowMs);
    store = r.store;
    if (r.error) notes.push(r.error);
    if (r.decided) {
      emit.push({
        type: "task.human.decided",
        payload: {
          id: r.decided.id,
          chose: r.decided.chose,
          decidedBy: r.decided.decidedBy,
          decidedAt: r.decided.decidedAt,
          title: r.decided.title,
          ...(r.decided.subject !== undefined ? { subject: r.decided.subject } : {}),
        },
        // the identity of the news is the decision, not the click: a double-submit is one answer
        idempotency_key: `decided:${r.decided.id}`,
      });

      // THE VISA. The asker named an option and a type; only that option, chosen by a person, turns
      // into work. Anything else the person picked ends the matter here.
      const on = r.decided.subject?.emitOn;
      if (on && on.option === r.decided.chose && on.type) {
        emit.push({
          type: on.type,
          payload: { ...(r.decided.subject ?? {}), decidedBy: r.decided.decidedBy, decision: r.decided.id },
          idempotency_key: `${on.type}:${r.decided.id}`,
        });
        notes.push(`${r.decided.decidedBy} authorised ${on.type} for ${r.decided.id}`);
      }
    }
  }

  // 3 · always: has anything run out of time
  const e = expire(store, nowMs);
  store = e.store;
  for (const d of e.turned) {
    emit.push({
      type: "task.human.decision_overdue",
      // Overdue is NOT consent. Whoever consumes this may chase, escalate or give up — it may never
      // treat the silence as the answer, which is the difference between a deadline and a default.
      payload: { id: d.id, title: d.title, owner: d.owner, dueAt: d.dueAt, ...(d.subject !== undefined ? { subject: d.subject } : {}) },
      idempotency_key: `overdue:${d.id}`,
    });
  }

  mkdirSync(ctx.paths.cellOut, { recursive: true });
  writeFileSync(path, JSON.stringify(store, null, 2));

  return {
    output: {
      decisions: store,
      ...(emit.length ? { emit } : {}),
      open: store.filter((d) => d.state === "open").length,
      overdue: store.filter((d) => d.state === "overdue").length,
      ...(notes.length ? { notes } : {}),
    },
    evidence: [path],
  };
}
