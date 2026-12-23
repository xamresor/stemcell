// The escalation organ. The tests that matter are about WHICH items are open — that projection is the
// difference between a page a person trusts and a page they stop reading.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, serveCell } from "@stem-cell/cell";
import { renderInbox } from "../steps/draw.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

const REGISTRY = new StaticRegistry([
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: [], produces: ["task.human.reply"], cell_contract_version: 1 },
  { name: "task-intake", domain: "planning", workflow: "task-intake", consumes: ["task.human.reply"], produces: [], cell_contract_version: 1 },
]);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-inbox-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  const open = async () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  return { root, clock, medium, open, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

/** A cell asking for a person, the way the engine writes it. */
const escalate = (journal, cell, runId, note) =>
  journal.append({ runId, cell, step: "do", executor: "code", ms: 1, outputHash: "", status: "needs_human", note });

test("the manifest declares a window whose tab and socket agree, and no effects", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.equal(m.serve.port, undefined, "a window does not choose a port — the organism has one door");
  assert.equal(m.ui.port, undefined, "and a tab does not carry one either");
  assert.equal(m.steps.map((s) => `${s.name}:${s.executor}`).join(" → "), "watch:observe → pending:code → draw:code");
  assert.equal(m.steps[0].view, "inbox");
  assert.deepEqual(m.effects, []);
  const reply = m.serve.routes.find((r) => r.path === "/reply");
  assert.equal(reply.kind, "emit", "a person sending is not a person entering the cell");
  assert.equal(reply.type, "task.human.reply");
  // Answering a DECISION is different: it must be recorded before it is announced, or a redelivery
  // re-announces something the store still shows as open. Invoke goes through the queue like anything
  // else, so this is still not a private door (LAYERS R1).
  const decide = m.serve.routes.find((r) => r.path === "/decide");
  assert.equal(decide.kind, "invoke");
  assert.deepEqual(m.produces, ["task.comms.send_requested", "task.human.decision_waits", "task.human.reply", "task.human.decided", "task.human.decision_overdue", "task.cell.build_requested"]);
});

test("a tick draws what is waiting, from the journal and nothing else", async () => {
  const f = fixture();
  escalate(f.medium.journal, "jira-spec-drafter", "PROJ-77", "no credentials for jira");
  escalate(f.medium.journal, "day-brief", "2026-08-01", "the calendar returned nothing and that is unusual");
  const cell = await f.open();
  const receipt = await cell.render({}, "tick:1");

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.evidence.length, 3, "the decision store, the page, and the same thing as JSON");
  const json = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("inbox.json")), "utf8"));
  assert.deepEqual(json.cells, ["day-brief", "jira-spec-drafter"]);
  assert.equal(json.open.length, 2);
  const html = readFileSync(receipt.evidence.find((p) => p.endsWith(".html")), "utf8");
  assert.match(html, /no credentials for jira/);
  f.cleanup();
});

test("an item a later ok run closed is gone from the page — that is what makes it worth reading", async () => {
  const f = fixture();
  escalate(f.medium.journal, "day-brief", "2026-08-01", "needs a person");
  f.clock.advance(60_000);
  // A LATER RUN of the same task, finished: nobody is waiting any more. Note the runId — an ok step
  // inside the very run that asked for a person does not close it, and should not: that run still
  // stopped and asked. The task key is the runId without its attempt suffix, which is what ties them.
  f.medium.journal.append({ runId: "2026-08-01:1", cell: "day-brief", step: "do", executor: "code", ms: 1, outputHash: "x", status: "ok" });

  const cell = await f.open();
  const receipt = await cell.render({}, "tick:2");
  const json = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("inbox.json")), "utf8"));
  assert.deepEqual(json.open, []);
  f.cleanup();
});

test("a reply is an envelope on the wire — no private store, and nobody names the recipient", async () => {
  const f = fixture();
  const cell = await f.open();
  const fan = cell.send("task.human.reply", { target: "jira-spec-drafter", taskKey: "PROJ-77", text: "creds added, re-run" }, "reply:abc");

  assert.deepEqual(fan.delivered, ["task-intake"], "the contact rule decided this, not the sender");
  assert.equal(f.medium.delivery.isDuplicate("task-intake", "reply:abc"), true);
  // the same key again is the same reply: a double-clicked button is one message
  const again = cell.send("task.human.reply", { target: "jira-spec-drafter", taskKey: "PROJ-77", text: "creds added, re-run" }, "reply:abc");
  assert.deepEqual(again.delivered, []);
  assert.deepEqual(again.deduped, ["task-intake"]);
  f.cleanup();
});

test("a window may only send what its cell declares", async () => {
  const f = fixture();
  const cell = await f.open();
  assert.throws(() => cell.send("task.uat.spec_requested", {}, "k"), /does not produce/);
  assert.throws(() => cell.send("task.human.reply", {}, "  "), /needs an idempotency key/);
  f.cleanup();
});

test("the reply box on the page reaches the wire, and a GET cannot fire it", async () => {
  const f = fixture();
  const cell = await f.open();
  const s = await serveCell(cell, {
    journal: f.medium.journal,
    clock: f.medium.clock,
    delivery: f.medium.delivery,
    emit: (cellName, type, payload, key) => { assert.equal(cellName, "human-inbox", "the sender is the cell whose route was hit"); return cell.send(type, payload, key); },
    port: 0,
    snapshot: false,
    log: () => {},
    // The acting routes are default-deny (serve.ts, invariant 10). This test is about the reply box
    // reaching the wire, not about the lock, so it says out loud that this instance is unlocked —
    // exactly as an operator would with STEM_CELL_CONSOLE_OPEN=1.
    allowUnlockedActions: true,
  });
  const url = `http://127.0.0.1:${s.port}/cell/human-inbox`;

  assert.equal((await fetch(`${url}/reply`)).status, 405, "a link preview must not answer for a person");

  const res = await fetch(`${url}/reply`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "reply:from-the-page" },
    body: JSON.stringify({ target: "jira-spec-drafter", taskKey: "PROJ-77", text: "готово, перезапускай" }),
  });
  assert.equal(res.status, 202);
  assert.deepEqual((await res.json()).delivered, ["task-intake"]);
  // journalled, so every projection can see that a person acted — including this cell's own page
  assert.ok(f.medium.journal.read({ cell: "human-inbox" }).some((e) => e.step === "emit" && e.note.includes("task-intake")));

  await s.close();
  f.cleanup();
});

test("the page says so plainly when nothing is waiting", () => {
  const html = renderInbox({ open: [], cells: [] }, Date.now());
  assert.match(html, /организм никого не ждёт/);
  // and it escapes what a cell put in a note: a reason is text, never markup
  const nasty = renderInbox({ open: [{ cell: "c", taskKey: "t", runId: "r", step: "s", ts: new Date().toISOString(), note: "<script>alert(1)</script>" }], cells: ["c"] }, Date.now());
  assert.ok(!nasty.includes("<script>alert(1)</script>"));
  assert.match(nasty, /&lt;script&gt;/);
});
