// task-intake: classify (the model, answered by a port a test owns) + route (the real module).
//
// Every test runs the WHOLE cell through layer 2, so what is asserted is what actually reached the wire
// — v2 could only check the specs the step returned, because the fan-out lived in the cell.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import route, { readVerdict } from "../steps/route.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

/** Two cells that exist only to be listened for — the contact rule needs consumers to fan out to. */
const REGISTRY = new StaticRegistry([
  { name: "task-intake", domain: "planning", workflow: "task-intake", consumes: ["task.comms.telegram_message", "task.human.reply", "task.comms.mail_message"], produces: ["task.uat.spec_requested", "task.crm.record_requested", "task.crm.query_requested", "task.comms.telegram_reply_requested", "task.comms.mail_send_requested"], cell_contract_version: 1 },
  { name: "contact-intake", domain: "crm", workflow: "contact-intake", consumes: ["task.crm.record_requested"], produces: [], cell_contract_version: 1 },
  { name: "pipeline-tracker", domain: "crm", workflow: "pipeline-tracker", consumes: ["task.crm.query_requested"], produces: [], cell_contract_version: 1 },
  { name: "mail-gateway", domain: "comms", workflow: "mail", consumes: ["task.comms.mail_send_requested"], produces: [], cell_contract_version: 1 },
  { name: "jira-spec-drafter", domain: "uat", workflow: "spec", consumes: ["task.uat.spec_requested"], produces: [], cell_contract_version: 1 },
  { name: "telegram-gateway", domain: "comms", workflow: "chat", consumes: ["task.comms.telegram_reply_requested"], produces: [], cell_contract_version: 1 },
]);

/** A model that answers with exactly what the test wants classify to have said. */
const saying = (text) => ({ name: "canned", call: async () => ({ text, costUsd: 0.004 }) });

async function open(verdictText) {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
    model: saying(verdictText),
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY, grants: ["corpus.egress"] });
  return { root, medium, cell, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

const verdict = (o) => JSON.stringify({ intent: "other", key: null, summary: "", reply: "", ...o });

test("the manifest carries the throttles its generative step demands, and declares the one effect it has", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.equal(m.steps.map((s) => `${s.name}:${s.executor}`).join(" → "), "classify:ai → route:code");
  assert.equal(m.queue_limit, 100);
  assert.equal(m.max_runs_per_hour, 60);
  assert.equal(m.budget.max_usd_per_run, 0.1);
  assert.deepEqual(m.effects, ["corpus.egress"], "a message goes to a model; sending the reply is the gateway's effect, not this cell's");
  assert.deepEqual(m.consumes, ["task.comms.telegram_message", "task.human.reply", "task.comms.mail_message"], "three inlets, one pipeline");
  assert.ok(m.produces.includes("task.crm.record_requested") && m.produces.includes("task.crm.query_requested"), "the картотека's two doors");
});

test("'sdelaj speku po PROJ-2404' → a spec request keyed by the ISSUE, plus a confirmation to the chat", async () => {
  const f = await open(verdict({ intent: "spec_draft", key: "PROJ-2404", summary: "спека по PROJ-2404", reply: "Принято: PROJ-2404 в очереди." }));
  const receipt = await f.cell.invoke(
    { update_id: 500, chat_id: 777, text: "sdelaj speku po PROJ-2404", from: "romans" },
    { type: "task.comms.telegram_message", idempotencyKey: "tg:500" },
  );

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.costUsd, 0.004);
  assert.deepEqual(
    receipt.emitted.flatMap((e) => e.delivered),
    ["jira-spec-drafter", "telegram-gateway"],
  );
  // The identity that matters: the spec for PROJ-2404, not "the spec asked for in message 500". Somebody
  // asking again tomorrow is asking for the same spec, and the wire refuses the second one.
  assert.equal(f.medium.delivery.isDuplicate("jira-spec-drafter", "spec-draft:PROJ-2404"), true);
  assert.equal(f.medium.delivery.isDuplicate("telegram-gateway", "reply:tg:500"), true);
  f.cleanup();
});

test("the same issue asked twice by two people is one piece of work", async () => {
  const f = await open(verdict({ intent: "spec_draft", key: "PROJ-2404", summary: "спека", reply: "ок" }));
  await f.cell.invoke({ update_id: 500, chat_id: 777, text: "spec PROJ-2404", from: "romans" }, { type: "task.comms.telegram_message", idempotencyKey: "tg:500" });
  const second = await f.cell.invoke({ update_id: 501, chat_id: 778, text: "spec PROJ-2404 pls", from: "anna" }, { type: "task.comms.telegram_message", idempotencyKey: "tg:501" });

  assert.equal(second.status, "ok");
  const spec = second.emitted.find((e) => e.consumers.includes("jira-spec-drafter"));
  assert.deepEqual(spec.delivered, [], "the drafter already has this spec on its queue");
  assert.deepEqual(spec.deduped, ["jira-spec-drafter"]);
  // the SECOND person still gets an answer — dedupe is about work, not about politeness
  const reply = second.emitted.find((e) => e.consumers.includes("telegram-gateway"));
  assert.deepEqual(reply.delivered, ["telegram-gateway"]);
  f.cleanup();
});

test("the deterministic floor: classify misses the key and the raw text rescues it", async () => {
  const f = await open(verdict({ intent: "spec_draft", key: null, summary: "план по таске", reply: "" }));
  const receipt = await f.cell.invoke(
    { update_id: 501, chat_id: 777, text: "глянь proj-2402 и сделай план", from: "romans" },
    { type: "task.comms.telegram_message", idempotencyKey: "tg:501" },
  );
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(f.medium.delivery.isDuplicate("jira-spec-drafter", "spec-draft:PROJ-2402"), true, "uppercased out of the raw text");
  f.cleanup();
});

test("a spec intent with no key anywhere bills nothing and asks for the key", async () => {
  const f = await open(verdict({ intent: "spec_draft", key: null, summary: "спека", reply: "Нужен ключ задачи (SM-XXXX) — по какой именно?" }));
  const receipt = await f.cell.invoke(
    { update_id: 502, chat_id: 777, text: "сделай спеку по той таске про ретеншн", from: "romans" },
    { type: "task.comms.telegram_message", idempotencyKey: "tg:502" },
  );
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.emitted.length, 1, "no work envelope — nothing downstream is asked to spend");
  assert.deepEqual(receipt.emitted[0].consumers, ["telegram-gateway"]);
  f.cleanup();
});

test("an unusable verdict goes to a person, and is neither a crash nor a quiet ok", async () => {
  const f = await open("I'm afraid I can't do that, Dave.");
  const receipt = await f.cell.invoke({ update_id: 503, chat_id: 777, text: "что-то", from: "romans" }, { type: "task.comms.telegram_message", idempotencyKey: "tg:503" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error, /no usable verdict/);
  assert.equal(receipt.emitted.length, 0, "nothing is sent on a verdict nobody could read");
  f.cleanup();
});

test("a model that wraps its JSON in a fence, or in prose, is still readable", () => {
  const wanted = { intent: "spec_draft", key: "PROJ-1", summary: "s", reply: "r" };
  assert.deepEqual(readVerdict({ classify: { text: "```json\n" + JSON.stringify(wanted) + "\n```" } }), wanted);
  assert.deepEqual(readVerdict({ classify: { text: "Sure! Here you go:\n" + JSON.stringify(wanted) } }), wanted);
  assert.equal(readVerdict({ classify: { text: "no json here" } }), undefined);
  assert.equal(readVerdict({}), undefined);
});

test("a human reply re-requests the work with a FRESH identity — dedupe must not eat a restart", async () => {
  // Straight at the module: a human reply has no chat behind it, so there is nothing to answer, and the
  // point of the test is the key rather than the plumbing.
  const res = await route({
    runId: "reply:abc:1",
    type: "task.human.reply",
    input: { from: "human", text: "сделал, перезапускай", target: "jira-spec-drafter", taskKey: "PROJ-77", update_id: "reply:abc" },
    state: { classify: { text: JSON.stringify({ intent: "spec_draft", key: "PROJ-77", summary: "re-run", reply: "ок" }) } },
  });
  const { emit } = res.output;
  assert.equal(emit.length, 1, "no chat behind a human reply → no telegram envelope");
  assert.equal(emit[0].type, "task.uat.spec_requested");
  assert.equal(emit[0].idempotency_key, "spec-draft:PROJ-77:reply:abc", "the same spec, deliberately asked again");
});

test("a human note with no key emits nothing and does not fall over", async () => {
  const res = await route({
    runId: "reply:note1:1",
    type: "task.human.reply",
    input: { from: "human", text: "просто заметка клетке", taskKey: "note", update_id: "reply:note1" },
    state: { classify: { text: JSON.stringify({ intent: "other", key: null, summary: "note", reply: "записал" }) } },
  });
  assert.deepEqual(res.output.emit, []);
  assert.match(res.output.reply, /записал/);
});

test("a reply arriving through the OTHER inlet is a restart, end to end — the wire must not swallow it", async () => {
  // The bug this pins: the first version of the port guessed the inlet from the payload's shape, so a
  // person's reply was routed as a chat message and keyed `spec-draft:PROJ-77` — the same key the original
  // ask used. The wire then deduped the restart away, and the person's "I fixed it, run again" did
  // nothing at all, silently. Layer 2 hands the step the envelope's type now.
  const f = await open(verdict({ intent: "spec_draft", key: "PROJ-77", summary: "re-run", reply: "ок" }));

  const asked = await f.cell.invoke({ update_id: 900, chat_id: 5, text: "spec PROJ-77" }, { type: "task.comms.telegram_message", idempotencyKey: "tg:900" });
  assert.equal(asked.status, "ok", asked.error ?? "");
  assert.equal(f.medium.delivery.isDuplicate("jira-spec-drafter", "spec-draft:PROJ-77"), true);

  const restart = await f.cell.invoke(
    { target: "jira-spec-drafter", taskKey: "PROJ-77", text: "creds added, перезапускай" },
    { type: "task.human.reply", idempotencyKey: "reply:xyz" },
  );
  assert.equal(restart.status, "ok", restart.error ?? "");
  const spec = restart.emitted.find((e) => e.consumers.includes("jira-spec-drafter"));
  assert.deepEqual(spec.delivered, ["jira-spec-drafter"], "a deliberate restart gets through");
  assert.equal(f.medium.delivery.isDuplicate("jira-spec-drafter", "spec-draft:PROJ-77:reply:xyz"), true);
  // no chat behind a reply, so nobody is messaged about it
  assert.equal(restart.emitted.length, 1);
  f.cleanup();
});

test("a note about a person goes to the картотека whole, and the chat is NOT answered from here", async () => {
  const f = await open(verdict({ intent: "crm_record", summary: "met Anna", reply: "noted" }));
  const receipt = await f.cell.invoke(
    { update_id: 600, chat_id: 777, text: "met Anna Berg from UNICEF, workshop in Q1, follow up 15 Oct", from: "romans" },
    { type: "task.comms.telegram_message", idempotencyKey: "tg:600" },
  );
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered), ["contact-intake"], "the cell that records answers; two replies would be a promise and a fact");
  const claimed = f.medium.delivery.claimNext("contact-intake");
  const p = JSON.parse(claimed.body).metadata["stemcell.payload"];
  assert.equal(p.text, "met Anna Berg from UNICEF, workshop in Q1, follow up 15 Oct", "the note travels whole — contact-intake reads it with the deployment's vocabulary");
  assert.equal(p.chat_id, 777, "and knows where to answer");
  assert.equal(f.medium.delivery.isDuplicate("contact-intake", "crm-record:600"), true);
  f.cleanup();
});

test("a question about the book goes to the tracker; an e-mailed one carries who to write back to", async () => {
  const f = await open(verdict({ intent: "crm_query", summary: "who is stalled" }));
  const receipt = await f.cell.invoke(
    { message_id: "<m1@example.org>", from_email: "owner@example.org", from_name: "Owner", subject: "quick one", text: "who went quiet this month?" },
    { type: "task.comms.mail_message", idempotencyKey: "mail:m1" },
  );
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered), ["pipeline-tracker"]);
  const p = JSON.parse(f.medium.delivery.claimNext("pipeline-tracker").body).metadata["stemcell.payload"];
  assert.equal(p.reply_to, "owner@example.org");
  assert.equal(p.chat_id, undefined, "no chat behind an e-mail");
  f.cleanup();
});

test("an e-mail that is not about the book is answered by e-mail", async () => {
  const f = await open(verdict({ intent: "other", reply: "I only take notes and questions about your contacts." }));
  const receipt = await f.cell.invoke(
    { message_id: "<m2@example.org>", from_email: "owner@example.org", subject: "hi", text: "hello there" },
    { type: "task.comms.mail_message", idempotencyKey: "mail:m2" },
  );
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered), ["mail-gateway"]);
  const p = JSON.parse(f.medium.delivery.claimNext("mail-gateway").body).metadata["stemcell.payload"];
  assert.equal(p.to, "owner@example.org");
  assert.equal(p.subject, "Re: hi");
  f.cleanup();
});
