// The store of hanging decisions — and the one place in this cell that keeps state on purpose.
//
// WHY THIS IS NOT THE MISTAKE THE MANIFEST WARNS ABOUT. v2 kept `out/replies.jsonl`, "the central record"
// of what people wrote, and it was a second copy of something the wire already had: a reply IS an
// envelope, and the output feed keeps every envelope. A pending DECISION is different in kind. The
// request that asked for it was consumed and settled; whether anybody has answered it, who owns it, and
// whether its deadline has passed are facts that exist nowhere else. Deleting this file loses
// information; deleting replies.jsonl lost nothing.
//
// A needs_human run and a decision are also different things, and the page shows them apart:
//
//   needs_human  a cell got stuck. Nobody is named, there is no deadline, and it closes BY ITSELF the
//                moment a later ok run of the same task succeeds. Nothing to answer — something to fix.
//   decision     somebody must CHOOSE, from named options, by a date, and it is one person's job. It
//                closes only when that person chooses, or when the deadline passes without them.
//
// Everything here is pure over a plain object, so the whole lifecycle is testable without a disk, a
// clock or a model.

/** @typedef {"open"|"decided"|"overdue"} DecisionState */

/**
 * @typedef {object} Decision
 * @property {string} id            stable, and the idempotency key of the request that asked for it
 * @property {string} title         one line a person reads in a list
 * @property {string} [detail]      the case for and against, as text. Data, never markup.
 * @property {string[]} options     what may be chosen. A decision with one option is not a decision.
 * @property {Record<string, string>} [labels]  an option → the words a person reads on its button
 * @property {string} [wordsFor]    the option that is a choice only together with words of the person's own
 * @property {string} [wordsFrom]   what these words start from, so that a small correction is a small one
 * @property {string} owner         WHOSE job this is. "somebody" is how a decision waits forever.
 * @property {string} dueAt         ISO. A decision with no deadline is a decision with no urgency.
 * @property {string} createdAt
 * @property {string} [subject]     what it is ABOUT, for whoever consumes the answer
 * @property {string} [askedBy]     the cell that asked
 * @property {string} [askedIn]     the message that asked; the same message run again asks again under the same keys
 * @property {string} [trace]       the story it belongs to. The answer comes from another one and goes on with this
 * @property {DecisionState} state
 * @property {string} [chose]       the option that was picked
 * @property {string} [text]        the words that came with it
 * @property {string} [decidedBy]
 * @property {string} [decidedAt]
 */

export const DEFAULT_DUE_HOURS = 48;

/** A decision nobody owns is a decision nobody makes; a decision with no deadline never becomes urgent. */
export function decisionFrom(payload, nowMs, defaults = {}) {
  const p = payload ?? {};
  const options = Array.isArray(p.options) ? p.options.map(String).filter(Boolean) : [];
  const problems = [];
  if (!String(p.id ?? "").trim()) problems.push("a decision needs an id — it is what makes answering it twice harmless");
  if (!String(p.title ?? "").trim()) problems.push("a decision needs a title a person can read in a list");
  if (options.length < 2) problems.push("a decision needs at least two options — one option is an announcement");
  if (p.words_for !== undefined && !options.includes(p.words_for)) problems.push(`words_for names ${JSON.stringify(p.words_for)}, which is not one of the options`);
  if (problems.length) return { problems };

  const dueHours = Number(p.dueHours ?? defaults.dueHours ?? DEFAULT_DUE_HOURS);
  return {
    decision: {
      id: String(p.id).trim(),
      title: String(p.title).trim(),
      ...(p.detail ? { detail: String(p.detail) } : {}),
      options,
      ...(p.labels && typeof p.labels === "object" ? { labels: Object.fromEntries(options.filter((o) => p.labels[o]).map((o) => [o, String(p.labels[o])])) } : {}),
      ...(p.words_for !== undefined ? { wordsFor: p.words_for, wordsFrom: String(p.words_from ?? "") } : {}),
      // An unowned decision is the failure mode this whole store exists to prevent, so there is a
      // fallback owner rather than a blank — and the fallback is named in config, by a person.
      owner: String(p.owner ?? defaults.owner ?? "unassigned").trim(),
      dueAt: new Date(nowMs + (Number.isFinite(dueHours) ? dueHours : DEFAULT_DUE_HOURS) * 3_600_000).toISOString(),
      createdAt: new Date(nowMs).toISOString(),
      ...(p.subject !== undefined ? { subject: p.subject } : {}),
      ...(p.askedBy ? { askedBy: String(p.askedBy) } : {}),
      state: /** @type {DecisionState} */ ("open"),
    },
    problems: [],
  };
}

/**
 * Add a decision, or say why not.
 *
 * Re-asking with the same id is IGNORED rather than duplicated: the request may be redelivered, and two
 * cards for one question is how a person answers the wrong one (invariant 5).
 */
export function addDecision(store, decision) {
  if (store.some((d) => d.id === decision.id)) return { store, added: false };
  return { store: [...store, decision], added: true };
}

/**
 * Record a person's choice.
 *
 * Refuses an option nobody offered, and refuses to re-decide something already settled — a decision
 * that can be changed after the fact is a decision nothing downstream can act on.
 *
 * A settled decision may still be CORRECTED, and that is a different act: see `correct` below.
 */
export function decide(store, id, chose, who, nowMs, messageKey, text = "") {
  const d = store.find((x) => x.id === id);
  if (!d) return { store, error: `no decision ${JSON.stringify(id)} is waiting` };
  // The same request, run again: the answer was saved and the process died before anybody was told. It is
  // announced again under the same keys, so whoever did hear it the first time hears nothing new.
  if (d.state === "decided" && d.decidedIn !== undefined && d.decidedIn === messageKey) return { store, decided: d };
  if (d.state === "decided") return { store, error: `${id} was already decided: ${d.chose} by ${d.decidedBy}` };
  if (!d.options.includes(chose)) return { store, error: `${JSON.stringify(chose)} is not one of the options (${d.options.join(", ")})` };
  if (chose === d.wordsFor && !text.trim()) return { store, error: `${JSON.stringify(chose)} needs the words that go with it` };
  const decided = { ...d, state: "decided", chose, ...(chose === d.wordsFor ? { text: text.trim() } : {}), decidedBy: String(who || "unknown"), decidedAt: new Date(nowMs).toISOString(), ...(messageKey !== undefined ? { decidedIn: messageKey } : {}) };
  return { store: store.map((x) => (x.id === id ? decided : x)), decided };
}

/**
 * Record that the world went differently from what was decided.
 *
 * Real case (2026-08-19): three letters were decided "drop" and one of them was sent anyway. The store
 * could hold neither fact — `decide` refuses to re-decide, and rightly so, because a decision that changes
 * after the fact is one nothing downstream can trust. But then the store said "drop" about something that
 * had gone out, and the only honest record lived in a person's head.
 *
 * So the decision KEEPS what was decided and gains what actually happened. Downstream still reads `chose`;
 * a person reading the page sees both, and the gap between them is the interesting part — it is where a
 * process is wrong, or where somebody changed their mind and nobody wrote it down.
 */
export function correct(store, id, didInstead, who, nowMs, why = "") {
  const d = store.find((x) => x.id === id);
  if (!d) return { store, error: `no decision ${JSON.stringify(id)} exists` };
  if (d.state !== "decided") return { store, error: `${id} is ${d.state}: only a decided one can be corrected` };
  if (!d.options.includes(didInstead)) return { store, error: `${JSON.stringify(didInstead)} is not one of the options (${d.options.join(", ")})` };
  if (didInstead === d.chose) return { store, error: `${id} was already ${d.chose} — nothing to correct` };
  const corrected = {
    ...d,
    didInstead,
    correctedBy: String(who || "unknown"),
    correctedAt: new Date(nowMs).toISOString(),
    ...(why ? { correctionNote: String(why) } : {}),
  };
  return { store: store.map((x) => (x.id === id ? corrected : x)), corrected };
}

/**
 * Move past-due open decisions to `overdue`, and say which ones just moved.
 *
 * Overdue is NOT decided. Nothing downstream may treat a missed deadline as consent — that is the
 * difference between a deadline and a default, and getting it wrong is how "nobody objected" becomes an
 * approval nobody gave. What it does is make the silence loud: the ones that just turned are announced.
 */
export function expire(store, nowMs) {
  const turned = [];
  const next = store.map((d) => {
    if (d.state !== "open" || Date.parse(d.dueAt) > nowMs) return d;
    const over = { ...d, state: /** @type {DecisionState} */ ("overdue") };
    turned.push(over);
    return over;
  });
  return { store: next, turned };
}

/** Still waiting on a person: open first, soonest deadline first, then the ones nobody answered. */
export function hanging(store) {
  const rank = { open: 0, overdue: 1, decided: 2 };
  return store
    .filter((d) => d.state !== "decided")
    .sort((a, b) => rank[a.state] - rank[b.state] || Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

/** How long is left, or how long it has been late. Negative means the deadline has passed. */
export const msLeft = (d, nowMs) => Date.parse(d.dueAt) - nowMs;
