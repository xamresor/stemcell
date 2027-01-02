// contact-intake: the matching and validation rules argued with directly, and the cell through layer 2 against
// a scripted model — what is asserted is what reached the disk and the wire.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { apply, parseClaim, norm, type Claim } from "../steps/cards.js";
import { readStore } from "../steps/store.js";
import { localDay } from "../steps/brief-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-09-10T09:00:00Z");
const TODAY = "2026-09-10";

// A consultant's words — the point of the exercise. Not the recruiter defaults.
const CONSULTING = {
  stages: ["Enquiry", "Call", "Proposal", "Agreed", "Delivered"],
  engagementTypes: ["speaking", "consulting", "training", "coaching", "academy"],
  relationshipLevels: ["Acknowledge", "Explore", "Act", "Identify", "Integrate", "Enlist"],
};
const OPTS = { today: TODAY, vocabulary: CONSULTING, retentionDays: 1095, legalBasis: "legitimate_interest", source: "owner_note", author: "owner" };
const EMPTY = { people: [], companies: [], assignments: [], candidacies: [], activities: [] };

const REGISTRY = new StaticRegistry([
  { name: "contact-intake", domain: "crm", workflow: "contact-intake", consumes: ["task.crm.record_requested"], produces: ["task.crm.recorded", "task.crm.refresh_due", "task.comms.telegram_reply_requested", "task.comms.mail_send_requested"], cell_contract_version: 1 },
  { name: "crm-gather", domain: "observability", workflow: "crm-gather", consumes: ["task.crm.refresh_due"], produces: ["task.crm.gathered"], cell_contract_version: 1 },
  { name: "telegram-gateway", domain: "comms", workflow: "chat", consumes: ["task.comms.telegram_reply_requested"], produces: [], cell_contract_version: 1 },
  { name: "mail-gateway", domain: "comms", workflow: "mail", consumes: ["task.comms.mail_send_requested"], produces: [], cell_contract_version: 1 },
]);

/** what a consumer would read: the envelope's payload, off the wire */
const payloadOf = (c: { body: string } | undefined): Record<string, unknown> =>
  c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {};

class ScriptedModel implements ModelPort {
  name = "scripted";
  calls: ModelCall[] = [];
  constructor(private readonly answer: string) {}
  async call(c: ModelCall): Promise<ModelResult> { this.calls.push(c); return { text: this.answer, costUsd: 0.003 }; }
}

const ANNA: Claim = {
  understood: true,
  people: [{ name: "Anna Berg", title: "Staff Development Officer", organisation: "UNICEF Geneva", email: null, relationship: "Explore" }],
  opportunity: { title: "Q1 engagement workshop", type: "training", stage: "Enquiry", person: "Anna Berg" },
  activity: { type: "meeting", body: "met at the Riga networking evening, keen on a workshop in Q1", date: TODAY, follow_up_date: "2026-10-15" },
  reply: "Recorded: Anna Berg (UNICEF Geneva), Q1 engagement workshop → Enquiry, follow-up 15 Oct.",
  question: null,
};

test("the manifest: one writer, two declared effects, a model that is never the last word", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.equal(m.steps.map((s) => `${s.name}:${s.executor}`).join(" → "), "brief:code → interpret:ai → record:code");
  assert.deepEqual(m.effects, ["corpus.egress", "territory.write"], "names go to a model; cards go into the client's territory");
  assert.deepEqual(m.consumes, ["task.crm.record_requested"]);
  assert.ok(m.produces.includes("task.crm.refresh_due"), "a card just written asks the board to look again");
  assert.deepEqual(m.health?.config, ["dataDir"], "a cartridge carries no client: the store's location is the deployment's word");
  assert.ok((m.budget?.max_usd_per_run ?? 0) > 0);
});

test("parseClaim: tolerates a fence and prose, refuses anything without `understood`", () => {
  assert.equal(parseClaim("```json\n" + JSON.stringify(ANNA) + "\n```")?.people[0]?.name, "Anna Berg");
  assert.equal(parseClaim("Sure! " + JSON.stringify(ANNA) + " hope this helps")?.opportunity?.stage, "Enquiry");
  assert.equal(parseClaim('{"people":[]}'), undefined);
  assert.equal(parseClaim("not json"), undefined);
});

test("apply: an empty book + one note → person, organisation, opportunity at its first stage, activity with a follow-up", () => {
  const r = apply(EMPTY, ANNA, OPTS);
  assert.ok(r.ok, JSON.stringify(r));
  const s = r.store;
  assert.equal(s.people.length, 1);
  assert.equal(s.people[0]!.first_name, "Anna");
  assert.equal(s.people[0]!.last_name, "Berg");
  assert.equal(s.people[0]!.relationship, "Explore");
  assert.equal(s.people[0]!.gdpr.last_contact_date, TODAY);
  assert.equal(s.people[0]!.gdpr.delete_after, "2029-09-09", "retention is a computed date, never a constant");
  assert.equal(s.companies[0]!.name, "UNICEF Geneva");
  assert.equal(s.people[0]!.current_company_id, s.companies[0]!.id);
  assert.equal(s.assignments[0]!.engagement_type, "training");
  assert.equal(s.assignments[0]!.client_company_id, s.companies[0]!.id);
  // THE RULE: the stage lives on the junction, not on the person
  assert.equal(s.candidacies.length, 1);
  assert.equal(s.candidacies[0]!.stage, "Enquiry");
  assert.equal(s.candidacies[0]!.next_action_date, "2026-10-15");
  assert.equal((s.people[0] as unknown as Record<string, unknown>)["stage"], undefined);
  assert.equal(s.activities.length, 1);
  assert.equal(s.activities[0]!.follow_up_date, "2026-10-15");
  assert.equal(s.activities[0]!.parent_type, "candidacy");
  assert.deepEqual(r.changes.created, ["organisation UNICEF Geneva", "person Anna Berg", "opportunity Q1 engagement workshop"]);
});

test("apply: the same person again is MATCHED, not duplicated — and a stage change leaves a stage_move behind", () => {
  const first = apply(EMPTY, ANNA, OPTS);
  assert.ok(first.ok);
  const again: Claim = {
    understood: true,
    people: [{ name: "anna  BERG", organisation: "UNICEF Geneva" }],
    opportunity: { title: "Q1 Engagement Workshop", type: "training", stage: "Proposal", person: "anna BERG" },
    activity: { type: "email", body: "sent the proposal", date: TODAY },
  };
  const r = apply(first.store, again, OPTS);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.store.people.length, 1, "one Anna");
  assert.equal(r.store.companies.length, 1, "one UNICEF");
  assert.equal(r.store.assignments.length, 1, "one workshop — matched by title within the same client");
  assert.equal(r.store.candidacies[0]!.stage, "Proposal");
  const move = r.store.activities.find((a) => a.type === "stage_move");
  assert.equal(move?.body, "Enquiry → Proposal");
  assert.deepEqual(r.changes.created, []);
  assert.ok(r.changes.updated.includes("person Anna Berg"));
});

test("apply: a stage or a type outside the deployment's vocabulary refuses the WHOLE claim with the list", () => {
  const wrong: Claim = { ...ANNA, opportunity: { title: "talk", type: "speaking", stage: "Interview", person: "Anna Berg" } };
  const r = apply(EMPTY, wrong, OPTS);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.problems[0]!, /"Interview" is not one of: Enquiry \| Call/);
  }
  const wrongLevel: Claim = { understood: true, people: [{ name: "Bo Li", relationship: "Fan" }] };
  const r2 = apply(EMPTY, wrongLevel, OPTS);
  assert.equal(r2.ok, false);
});

test("apply: the recruiter defaults still hold when the deployment says nothing", () => {
  const recruiter = { ...OPTS, vocabulary: { stages: ["Sourced", "Contacted", "Screening", "Submitted to Client", "Interview", "Offer", "Placed"], engagementTypes: ["retained", "contingent"], relationshipLevels: [] } };
  const claim: Claim = { understood: true, people: [{ name: "Jānis Bērziņš", organisation: "NordFin", relationship: null }], opportunity: { title: "CFO search", type: "retained", stage: "Interview", person: "Jānis Bērziņš" } };
  const r = apply(EMPTY, claim, recruiter);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.store.candidacies[0]!.stage, "Interview");
  assert.equal(norm("Jānis Bērziņš"), "janis berzins", "diacritics never make two people out of one");
});

async function run(root: string, model: ModelPort, payload: Record<string, unknown>, dataDir: string) {
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress", "territory.write"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "contact-intake.json"), JSON.stringify({ dataDir, ...CONSULTING }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke(payload, { type: "task.crm.record_requested", idempotencyKey: `note:${payload["source"]}` });
  return { receipt, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("through layer 2: a note becomes cards on disk, a refresh for the board, a record and a reply to the chat", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const dataDir = join(root, "book");
  const model = new ScriptedModel(JSON.stringify(ANNA));
  const { receipt, medium, cleanup } = await run(root, model, { text: "met Anna Berg from UNICEF Geneva, keen on a workshop in Q1, follow up after 15 Oct", from: "owner", chat_id: 777, source: "tg:900" }, dataDir);

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(model.calls.length, 1);
  const prompt = model.calls[0]!.prompt;
  assert.ok(prompt.includes("Enquiry → Call → Proposal"), "the model was given the DEPLOYMENT's stages, not the cartridge's");
  assert.ok(prompt.includes("speaking | consulting"), "and its opportunity types");
  assert.ok(prompt.includes("the book is empty"), "and told what the book already holds");

  const s = readStore(dataDir);
  assert.equal(s.people.length, 1, "the card is on disk — evidence, not a claim");
  assert.ok(existsSync(join(dataDir, "candidacies.json")));
  assert.equal(s.candidacies[0]!.stage, "Enquiry");
  assert.ok(receipt.evidence.some((f) => f.endsWith("candidacies.json")));

  const delivered = receipt.emitted.flatMap((e) => e.delivered).sort();
  assert.deepEqual(delivered, ["crm-gather", "telegram-gateway"]);
  assert.equal(medium.delivery.isDuplicate("telegram-gateway", "reply:tg:tg:900"), true);
  const tg = payloadOf(medium.delivery.claimNext("telegram-gateway"));
  assert.equal(tg["chat_id"], 777);
  assert.match(String(tg["text"]), /Anna Berg/);
  cleanup();
});

test("through layer 2: a note that needs one more fact writes NOTHING and asks the owner instead", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const dataDir = join(root, "book");
  const model = new ScriptedModel(JSON.stringify({ understood: true, people: [{ name: "Anna" }], opportunity: null, activity: null, reply: "", question: "Which Anna — the one at UNICEF or the one at KPMG?" }));
  const { receipt, medium, cleanup } = await run(root, model, { text: "anna wants the deck", from: "owner", chat_id: 777, source: "tg:901" }, dataDir);

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(readStore(dataDir).people.length, 0, "nothing was written on a guess");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered), ["telegram-gateway"], "no record, no refresh — only the question");
  const tg = payloadOf(medium.delivery.claimNext("telegram-gateway"));
  assert.match(String(tg["text"]), /Which Anna/);
  cleanup();
});

test("through layer 2: a claim outside the vocabulary is refused, written nowhere, and the owner is told why", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const dataDir = join(root, "book");
  const model = new ScriptedModel(JSON.stringify({ ...ANNA, opportunity: { title: "talk", type: "keynote", stage: "Enquiry", person: "Anna Berg" } }));
  const { receipt, medium, cleanup } = await run(root, model, { text: "anna keynote", from: "owner", chat_id: 777, source: "tg:902" }, dataDir);

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const tg = payloadOf(medium.delivery.claimNext("telegram-gateway"));
  assert.match(String(tg["text"]), /"keynote" is not one of/, "the answer reached the chat the note came from");
  assert.equal(readStore(dataDir).people.length, 0);
  cleanup();
});

test("through layer 2: an e-mailed note is answered by e-mail, not by chat", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const dataDir = join(root, "book");
  const { receipt, cleanup } = await run(root, new ScriptedModel(JSON.stringify(ANNA)), { text: "met Anna Berg …", from: "owner", reply_to: "owner@example.org", subject: "note", source: "mail:1" }, dataDir);
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered).sort(), ["crm-gather", "mail-gateway"]);
  cleanup();
});

test("a cartridge with no dataDir refuses before a model is paid", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress", "territory.write"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const model = new ScriptedModel("{}");
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock, model };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({ text: "met Anna", from: "owner", source: "x" }, { type: "task.crm.record_requested", idempotencyKey: "note:x" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error ?? "", /dataDir/);
  assert.equal(model.calls.length, 0, "no model call without a store to write into");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("through layer 2: a refused claim with nobody to answer goes to a person", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-intake-"));
  const model = new ScriptedModel(JSON.stringify({ ...ANNA, opportunity: { title: "talk", type: "keynote", stage: "Enquiry" } }));
  const { receipt, cleanup } = await run(root, model, { text: "anna keynote", from: "owner", source: "file:1" }, join(root, "book"));
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error ?? "", /"keynote" is not one of/);
  cleanup();
});

test("parseClaim: a field of the wrong type is read as text or dropped — it never breaks the note", () => {
  const odd = parseClaim(JSON.stringify({ understood: true, people: [{ name: "Anna Berg", email: 37120000000, title: 5, organisation: { name: "x" } }, null, "Bo"], opportunity: [], activity: { type: "note", body: 12 }, question: false }));
  assert.deepEqual(odd?.people, [{ name: "Anna Berg", title: "5", organisation: null, email: null, relationship: null }]);
  assert.equal(odd?.question, null);
  const r = apply(EMPTY, odd!, OPTS);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.store.activities[0]!.body, "12");
});

test("today is the owner's day: after midnight in Riga it is no longer yesterday, whatever UTC says", () => {
  const ms = Date.parse("2026-09-10T22:30:00Z");
  assert.equal(localDay(ms, "Europe/Riga"), "2026-09-11");
  assert.equal(localDay(ms, "Europe/London"), "2026-09-10");
  assert.equal(localDay(ms, undefined), "2026-09-10", "no zone configured: UTC, as before");
});

test("apply: a card without addresses and labels is still a card", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-bare-"));
  mkdirSync(join(dir, "person"));
  writeFileSync(join(dir, "person", "p_tom.json"), JSON.stringify({ id: "p_tom", first_name: "Tom", last_name: "Reed", status: "active" }));
  const r = apply(readStore(dir), { ...ANNA, people: [{ name: "Tom Reed", email: "tom@example.com" }], opportunity: null }, OPTS);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.store.people.map((p) => [p.id, p.emails]), [["p_tom", ["tom@example.com"]]]);
  rmSync(dir, { recursive: true, force: true });
});
