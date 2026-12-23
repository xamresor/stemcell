// The self-healing loop, and the one property that makes it safe to have at all.
//
//   nurse            finds a wire nothing will ever carry            → task.ops.wiring_broken
//   human-inbox      turns it into a question with an owner and a deadline
//   a PERSON         chooses                                          → task.human.decided
//   …and only if they chose the option that authorises work           → task.cell.build_requested
//   cell-smith       forges the missing producer
//
// `task.cell.build_requested` is the only `_requested` type in the organism — the only imperative — and
// it can be put on the wire from exactly one place: here, after somebody signed for it. The visa is
// STRUCTURAL, not procedural. There is no path from a finding to a forge that skips a person, and these
// tests exist to keep it that way when somebody is in a hurry.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import pending from "../steps/pending.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

const REGISTRY = new StaticRegistry([
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.human.decision_requested", "task.ops.wiring_broken"], produces: ["task.human.reply", "task.human.decided", "task.human.decision_overdue", "task.cell.build_requested"], cell_contract_version: 1 },
  { name: "cell-smith", domain: "meta", workflow: "forge", consumes: ["task.cell.build_requested"], produces: ["task.cell.built"], cell_contract_version: 1 },
]);

const ctxFor = (root, type, input) => ({ type, input, config: { defaultOwner: "Romans", defaultDueHours: 48 }, paths: { cellOut: root }, state: {} });
const VERDICT = { cell: "waiter", type: "task.nobody.sends_this" };
/** What others may hear. The notes that this worker sends itself for later are not among it. */
const news = (res) => (res.output.emit ?? []).map((e) => e.type).filter((t) => t !== "task.human.decision_waits");

test("only human-inbox may put the organism's one imperative on the wire", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.ok(m.produces.includes("task.cell.build_requested"));
  assert.ok(m.consumes.includes("task.ops.wiring_broken"), "and it is woken by the nurse's finding");
  // Layer 2 refuses an undeclared emission, so this list IS the bound on what a person may authorise. The other one is
  // the question itself on its way to the owner; whatever else it might carry, the courier asks about it again.
  assert.deepEqual(m.produces.filter((t) => /_requested$/.test(t)), ["task.comms.send_requested", "task.cell.build_requested"]);
});

test("the nurse's finding becomes a question with an owner, a deadline and real options", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-"));
  const res = await pending(ctxFor(root, "task.ops.wiring_broken", VERDICT));

  assert.equal(res.output.open, 1);
  assert.deepEqual(news(res), [], "asking is not work — nothing downstream moves yet");
  const [d] = res.output.decisions;
  assert.equal(d.id, "wiring:waiter:task.nobody.sends_this");
  assert.equal(d.owner, "Romans");
  assert.deepEqual(d.options, ["forge", "retire", "leave"]);
  assert.equal(d.subject.emitOn.type, "task.cell.build_requested");
  assert.match(d.detail, /не запустится ни разу/);
  rmSync(root, { recursive: true, force: true });
});

// THE ONE THAT MATTERS.
test("no signature, no work — and the wrong signature is still no work", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-no-"));
  await pending(ctxFor(root, "task.ops.wiring_broken", VERDICT));

  const declined = await pending(ctxFor(root, "task.human.decision_requested", { decide: { id: "wiring:waiter:task.nobody.sends_this", chose: "retire", who: "Romans" } }));
  const types = declined.output.emit.map((e) => e.type);
  assert.deepEqual(types, ["task.human.decided"], "the answer is announced; the forge is NOT");
  assert.ok(!types.includes("task.cell.build_requested"));
  rmSync(root, { recursive: true, force: true });
});

test("the option that authorises work, chosen by a person, is what turns into work", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-yes-"));
  await pending(ctxFor(root, "task.ops.wiring_broken", VERDICT));

  const approved = await pending(ctxFor(root, "task.human.decision_requested", { decide: { id: "wiring:waiter:task.nobody.sends_this", chose: "forge", who: "Romans" } }));
  const build = approved.output.emit.find((e) => e.type === "task.cell.build_requested");
  assert.ok(build, "and only now");
  assert.equal(build.payload.type, "task.nobody.sends_this", "the forge is told which wire to connect");
  assert.equal(build.payload.decidedBy, "Romans", "and who signed for it — the trail the actor log does not have yet");
  assert.equal(build.idempotency_key, "task.cell.build_requested:wiring:waiter:task.nobody.sends_this");
  assert.match(approved.output.notes[0], /Romans authorised task\.cell\.build_requested/);
  rmSync(root, { recursive: true, force: true });
});

// The tempting shortcut, refused. A deadline that quietly becomes approval is how an automated loop
// does something nobody agreed to — and it would feel smooth right up until it did.
test("a deadline running out does NOT authorise the work", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-late-"));
  const ctx = ctxFor(root, "task.ops.wiring_broken", VERDICT);
  ctx.config = { ...ctx.config, defaultDueHours: -1 }; // already past due when it is written
  const res = await pending(ctx);

  const types = news(res);
  assert.deepEqual(types, ["task.human.decision_overdue"], "the silence is announced, loudly");
  assert.ok(!types.includes("task.cell.build_requested"), "and it authorises nothing");
  assert.equal(res.output.decisions[0].chose, undefined, "nothing was chosen, and nothing pretends otherwise");
  rmSync(root, { recursive: true, force: true });
});

test("through layer 2: the signed decision actually reaches cell-smith, and nobody named it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-wire-"));
  const clock = fixedClock(Date.parse("2026-08-02T10:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });

  const found = await cell.invoke(VERDICT, { idempotencyKey: "wiring:1", type: "task.ops.wiring_broken" });
  assert.equal(found.status, "ok", found.error ?? "");
  assert.equal(medium.delivery.depth("cell-smith"), 0, "a finding on its own forges nothing");

  const signed = await cell.invoke({ decide: { id: "wiring:waiter:task.nobody.sends_this", chose: "forge", who: "Romans" } }, { idempotencyKey: "decide:1" });
  assert.equal(signed.status, "ok", signed.error ?? "");

  const claimed = medium.delivery.claimNext("cell-smith");
  assert.ok(claimed, "the contact rule delivered it — human-inbox named a TYPE, never a recipient");
  const payload = JSON.parse(claimed.body).metadata["stemcell.payload"];
  assert.equal(payload.cell, "waiter");
  assert.equal(payload.decidedBy, "Romans");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("an answer saved but not announced is announced by the retry; the same button pressed later is not", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-visa-retry-"));
  await pending(ctxFor(root, "task.ops.wiring_broken", VERDICT));
  const press = (messageKey, chose = "forge") => pending({ ...ctxFor(root, "task.human.decision_requested", { decide: { id: "wiring:waiter:task.nobody.sends_this", chose, who: "Romans" } }), messageKey });
  const keys = (r) => (r.output.emit ?? []).map((e) => e.idempotency_key);

  const first = await press("answer:1");
  assert.equal(keys(first).length, 2);
  // the process died before the engine sent anything: the engine runs the same message again
  assert.deepEqual(keys(await press("answer:1")), keys(first));
  assert.deepEqual(keys(await press("answer:2")), [], "another press is not a retry");
  rmSync(root, { recursive: true, force: true });
});
