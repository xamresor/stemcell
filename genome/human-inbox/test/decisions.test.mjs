// The store of hanging decisions. Everything here defends two claims:
//
//   a decision has an OWNER and a DEADLINE, or it waits forever and nobody notices;
//   a deadline passing is NOT consent.
//
// The second is the one that would be quietly convenient to get wrong. Treating silence as approval
// makes an automated loop feel smooth right up to the day it does something nobody agreed to.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DUE_HOURS, addDecision, correct, decide, decisionFrom, expire, hanging, msLeft } from "../steps/decisions.mjs";
import pending, { readStore, storePath } from "../steps/pending.mjs";
import draw, { renderInbox } from "../steps/draw.mjs";

const NOW = Date.parse("2026-08-02T10:00:00.000Z");
const ASK = { id: "d1", title: "adopt the forged cell?", options: ["approve", "decline"], owner: "Romans", detail: "cell-smith drafted it; nobody has read it yet", askedBy: "nurse", subject: { cell: "greeter" } };

test("a decision needs an id, a title and at least two options", () => {
  assert.match(decisionFrom({ title: "t", options: ["a", "b"] }, NOW).problems[0], /needs an id/);
  assert.match(decisionFrom({ id: "x", options: ["a", "b"] }, NOW).problems[0], /needs a title/);
  const one = decisionFrom({ id: "x", title: "t", options: ["approve"] }, NOW);
  assert.match(one.problems[0], /one option is an announcement/);
});

test("an unnamed owner falls back to a NAME, never to a blank", () => {
  const { decision } = decisionFrom({ ...ASK, owner: undefined }, NOW, { owner: "Anna" });
  assert.equal(decision.owner, "Anna");
  const { decision: nobody } = decisionFrom({ ...ASK, owner: undefined }, NOW);
  assert.equal(nobody.owner, "unassigned", "still a word somebody can search for, not an empty string");
});

test("the deadline is real, and defaults when nobody sets one", () => {
  const { decision } = decisionFrom(ASK, NOW);
  assert.equal(decision.dueAt, new Date(NOW + DEFAULT_DUE_HOURS * 3_600_000).toISOString());
  const { decision: soon } = decisionFrom({ ...ASK, dueHours: 2 }, NOW);
  assert.equal(msLeft(soon, NOW), 2 * 3_600_000);
});

test("asking the same question twice is one card — a redelivery is not a second question", () => {
  const { decision } = decisionFrom(ASK, NOW);
  const first = addDecision([], decision);
  assert.equal(first.added, true);
  const again = addDecision(first.store, decision);
  assert.equal(again.added, false);
  assert.equal(again.store.length, 1);
});

test("a choice must be one of the offered options, and it settles once", () => {
  const { decision } = decisionFrom(ASK, NOW);
  const store = [decision];
  assert.match(decide(store, "d1", "maybe", "Romans", NOW).error, /not one of the options/);
  assert.match(decide(store, "nope", "approve", "Romans", NOW).error, /no decision/);

  const done = decide(store, "d1", "approve", "Romans", NOW);
  assert.equal(done.decided.state, "decided");
  assert.equal(done.decided.chose, "approve");
  assert.equal(done.decided.decidedBy, "Romans");
  // A decision that can be changed after the fact is a decision nothing downstream can act on.
  assert.match(decide(done.store, "d1", "decline", "Romans", NOW).error, /already decided: approve/);
});

// THE ONE THAT MATTERS.
test("a missed deadline is OVERDUE, and overdue is not consent", () => {
  const { decision } = decisionFrom({ ...ASK, dueHours: 1 }, NOW);
  const early = expire([decision], NOW + 30 * 60_000);
  assert.deepEqual(early.turned, [], "not due yet");
  assert.equal(early.store[0].state, "open");

  const late = expire([decision], NOW + 2 * 3_600_000);
  assert.equal(late.turned.length, 1, "the silence is announced");
  assert.equal(late.store[0].state, "overdue");
  assert.equal(late.store[0].chose, undefined, "nothing was chosen, and nothing may pretend otherwise");
  assert.notEqual(late.store[0].state, "decided");

  // and it only turns once — an overdue decision announced every minute is an alert nobody reads
  assert.deepEqual(expire(late.store, NOW + 3 * 3_600_000).turned, []);
});

test("hanging shows what is still owed, soonest first, and drops what is settled", () => {
  const far = decisionFrom({ ...ASK, id: "far", dueHours: 48 }, NOW).decision;
  const soon = decisionFrom({ ...ASK, id: "soon", dueHours: 2 }, NOW).decision;
  const done = decide([decisionFrom({ ...ASK, id: "done" }, NOW).decision], "done", "approve", "R", NOW).store[0];
  assert.deepEqual(hanging([far, done, soon]).map((d) => d.id), ["soon", "far"]);
});

// ── the step, against a real directory ────────────────────────────────────────

const ctxFor = (root, input = {}) => ({ input, config: { defaultOwner: "Romans", defaultDueHours: 48 }, paths: { cellOut: root }, state: {} });

test("the step records an asked decision and hands the answer back to the wire", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-dec-"));

  const asked = await pending(ctxFor(root, { decisionRequest: ASK }));
  assert.equal(asked.output.open, 1);
  assert.deepEqual([...new Set(asked.output.emit.map((e) => e.type))], ["task.human.decision_waits"], "asking is not news anybody downstream acts on: these are its own notes for later");
  assert.equal(readStore(storePath({ cellOut: root })).length, 1, "and it survives the run — that is the point of a store");

  const answered = await pending(ctxFor(root, { decide: { id: "d1", chose: "approve", who: "Romans" } }));
  assert.equal(answered.output.open, 0);
  const [emitted] = answered.output.emit;
  assert.equal(emitted.type, "task.human.decided");
  assert.equal(emitted.payload.chose, "approve");
  assert.deepEqual(emitted.payload.subject, { cell: "greeter" }, "what it was ABOUT travels with the answer");
  assert.equal(emitted.idempotency_key, "decided:d1", "the identity of the news is the decision, not the click");

  rmSync(root, { recursive: true, force: true });
});

test("a malformed request is the ASKER's bug, said out loud, and not a failed run", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-dec-bad-"));
  const res = await pending(ctxFor(root, { decisionRequest: { id: "x", title: "t", options: ["only-one"] } }));
  assert.equal(res.output.open, 0);
  assert.match(res.output.notes[0], /one option is an announcement/);
  rmSync(root, { recursive: true, force: true });
});

test("a corrupt store is a loud empty page, not a dead cell", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-dec-corrupt-"));
  writeFileSync(storePath({ cellOut: root }), "{not json");
  assert.deepEqual(readStore(storePath({ cellOut: root })), []);
  rmSync(root, { recursive: true, force: true });
});

test("a corrupt store is moved aside, never overwritten, and the page says so until somebody deals with it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-dec-aside-"));
  const torn = '[{"id":"d1","title":"adopt the forged cell?"';
  writeFileSync(storePath({ cellOut: root }), torn);

  await pending(ctxFor(root, {}));
  const kept = readdirSync(root).find((f) => f.startsWith("decisions.json.corrupt-"));
  assert.ok(kept, "the only copy of the hanging decisions is still on disk");
  assert.equal(readFileSync(join(root, kept), "utf8"), torn);

  // the page is redrawn every few seconds, so the second run must still carry the warning
  const second = await pending(ctxFor(root, {}));
  assert.match(second.output.lost, /decisions\.json\.corrupt-/);
  const drawn = await draw({ ...ctxFor(root, {}), state: { pending: second.output } });
  assert.ok(drawn.output.lost);
  assert.match(readFileSync(join(root, "inbox.html"), "utf8"), /could not be read/);

  unlinkSync(join(root, kept));
  assert.equal((await pending(ctxFor(root, {}))).output.lost, undefined);
  rmSync(root, { recursive: true, force: true });
});

test("the page shows the owner, the deadline, and says plainly that a missed one is not consent", () => {
  const open = decisionFrom({ ...ASK, dueHours: 3 }, NOW).decision;
  const late = expire([decisionFrom({ ...ASK, id: "late", dueHours: 1 }, NOW).decision], NOW + 7_200_000).store[0];
  const html = renderInbox({ open: [], cells: [] }, NOW + 7_200_000, [open, late]);

  assert.match(html, /хозяин: <b>Romans<\/b>/);
  assert.match(html, /срок 2026-08-0/);
  assert.match(html, /просрочено/);
  assert.match(html, /НЕ согласие/, "the page must never let a missed deadline read as an approval");
  assert.ok(!/\.innerHTML\s*=/.test(html), "a decision's detail is somebody's text: data, never markup");
});

test("a decision keeps what was decided and gains what actually happened", () => {
  // Real case, 2026-08-19: three letters were decided "drop", one went out anyway. `decide` refuses to
  // re-decide — correctly, since downstream must be able to trust a settled answer — so before this the
  // only honest record of the gap lived in somebody's head.
  const now = Date.parse("2026-08-19T10:00:00Z");
  let store = addDecision([], { id: "letter-x", title: "Отклик", options: ["send", "drop"], owner: "Romans" }, now).store;
  store = decide(store, "letter-x", "drop", "Romans", now).store;

  const r = correct(store, "letter-x", "send", "Romans", now + 60_000, "передумал, письмо ушло");
  assert.equal(r.error, undefined);
  const d = r.store.find((x) => x.id === "letter-x");
  assert.equal(d.chose, "drop", "what was decided is not rewritten");
  assert.equal(d.didInstead, "send", "and what happened is recorded beside it");
  assert.equal(d.correctionNote, "передумал, письмо ушло");
  assert.equal(d.state, "decided");
});

test("a correction refuses what a decision never offered, an unsettled decision, and a no-op", () => {
  const now = Date.parse("2026-08-19T10:00:00Z");
  let store = addDecision([], { id: "d1", title: "T", options: ["send", "drop"], owner: "R" }, now).store;
  assert.match(correct(store, "d1", "send", "R", now).error, /only a decided one/);
  store = decide(store, "d1", "drop", "R", now).store;
  assert.match(correct(store, "d1", "burn", "R", now).error, /not one of the options/);
  assert.match(correct(store, "d1", "drop", "R", now).error, /nothing to correct/);
  assert.match(correct(store, "nope", "send", "R", now).error, /no decision/);
});
