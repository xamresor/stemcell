// pipeline-tracker: the date arithmetic argued with directly, and the cell through layer 2 on a synthetic book.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import type { Activity, Candidacy, Company, Person, Assignment } from "../../../contracts/crm.js";
import { flags, render } from "../steps/flags.js";
import { localDay } from "../steps/collect-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const TODAY = "2026-09-10";
const NOW = Date.parse(`${TODAY}T08:00:00Z`);
const STAGES = ["Enquiry", "Call", "Proposal", "Agreed", "Delivered"];
const T = { coldDays: 21, quietDays: 90, upcomingDays: 7, terminalStage: "Delivered" };
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);

const gdpr = (last: string) => ({ legal_basis: "legitimate_interest", source_of_data: "owner_note", outcome_status: "active", last_contact_date: last, delete_after: "2029-01-01" });
const P = (id: string, first: string, last: string, lastContact: string, o: Partial<Person> = {}): Person => ({ id, first_name: first, last_name: last, emails: [], phones: [], skills: [], tags: [], status: "active", gdpr: gdpr(lastContact), created: daysAgo(200), updated: daysAgo(200), ...o });

function book(): { people: Person[]; companies: Company[]; assignments: Assignment[]; candidacies: Candidacy[]; activities: Activity[] } {
  const companies: Company[] = [{ id: "co_unicef", name: "UNICEF Geneva", status: "client", created: daysAgo(300), updated: daysAgo(300) }];
  const people = [
    P("p_anna", "Anna", "Berg", daysAgo(3), { current_company_id: "co_unicef", current_title: "Staff Development Officer" }),
    P("p_ryan", "Ryan", "Baum", daysAgo(120), { current_title: "Founder" }), // quiet
    P("p_meg", "Megan", "Moritz", daysAgo(95), { status: "do_not_contact" as const, gdpr: { ...gdpr(daysAgo(95)), do_not_contact: true } }), // never listed
    P("p_bo", "Bo", "Li", daysAgo(10)),
  ];
  const assignments: Assignment[] = [
    { id: "as_ws", ref: "UNICEF-WS", role_title: "Q1 engagement workshop", client_company_id: "co_unicef", client_contact_ids: ["p_anna"], engagement_type: "training", status: "open", target_company_ids: [], opened: daysAgo(30) },
    { id: "as_talk", ref: "IND-TALK", role_title: "Keynote at summit", client_company_id: "co_unicef", client_contact_ids: ["p_bo"], engagement_type: "speaking", status: "open", target_company_ids: [], opened: daysAgo(60) },
    { id: "as_done", ref: "IND-DONE", role_title: "Coaching block", client_company_id: "co_unicef", client_contact_ids: [], engagement_type: "coaching", status: "closed", target_company_ids: [], opened: daysAgo(90) },
  ];
  const candidacies: Candidacy[] = [
    { id: "cd_anna", person_id: "p_anna", assignment_id: "as_ws", role_on_mandate: "candidate", stage: "Proposal", next_action_date: daysAgo(2), last_activity_at: daysAgo(3), created: daysAgo(30), updated: daysAgo(3) }, // overdue next action
    { id: "cd_bo", person_id: "p_bo", assignment_id: "as_talk", role_on_mandate: "candidate", stage: "Call", last_activity_at: daysAgo(40), created: daysAgo(60), updated: daysAgo(40) }, // stalled
    { id: "cd_done", person_id: "p_bo", assignment_id: "as_done", role_on_mandate: "candidate", stage: "Delivered", last_activity_at: daysAgo(80), created: daysAgo(90), updated: daysAgo(80) }, // terminal: never stalled
  ];
  const activities: Activity[] = [
    { id: "act_1", type: "meeting", body: "send the proposal deck", date: `${daysAgo(9)}T12:00:00Z`, parent_type: "candidacy", parent_id: "cd_anna", follow_up_date: daysAgo(5), done: false }, // overdue promise
    { id: "act_2", type: "note", body: "ping about the summit dates", date: `${daysAgo(1)}T12:00:00Z`, parent_type: "person", parent_id: "p_bo", follow_up_date: daysAgo(-3), done: false }, // upcoming
    { id: "act_3", type: "call", body: "already handled", date: `${daysAgo(20)}T12:00:00Z`, parent_type: "person", parent_id: "p_ryan", follow_up_date: daysAgo(15), done: true }, // done: silent
  ];
  return { people, companies, assignments, candidacies, activities };
}

test("the manifest: zero LLM, no effects, two inlets, decisions and replies out", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.ok(!m.needs.includes("model") && !m.needs.includes("budget"), "comparing two dates is not a model's job");
  assert.deepEqual(m.effects, []);
  assert.deepEqual(m.consumes, ["task.crm.review_due", "task.crm.query_requested"]);
  assert.ok(m.produces.includes("task.human.decision_requested"));
  assert.deepEqual(m.steps.map((s) => `${s.name}:${s.executor}`), ["collect:code", "notify:code"]);
});

test("flags: overdue promise + overdue next action, one stalled, one quiet, one upcoming — and the silent ones stay silent", () => {
  const f = flags(book(), TODAY, T);
  assert.deepEqual(f.overdue.map((i) => `${i.kind}:${i.who}`), ["followup:Anna Berg", "next_action:Anna Berg"]);
  assert.equal(f.overdue[0]!.days, 5);
  assert.deepEqual(f.stalled.map((i) => i.who), ["Bo Li"], "the delivered block is terminal and never stalls; Anna moved 3 days ago");
  assert.deepEqual(f.quiet.map((i) => i.who), ["Ryan Baum"], "do-not-contact is never on a list that asks to contact");
  assert.deepEqual(f.upcoming.map((i) => `${i.who}:${i.days}`), ["Bo Li:3"]);
  assert.equal(f.counts.open, 2);
  const text = render(f, 15, TODAY);
  assert.match(text, /⏰ Overdue \(2\)/);
  assert.match(text, /Ryan Baum — Founder, last contact/);
  assert.doesNotMatch(text, /Megan/);
});

test("render: an empty book says all clear, and long lists are counted rather than cut silently", () => {
  const empty = flags({ people: [], companies: [], assignments: [], candidacies: [], activities: [] }, TODAY, T);
  assert.match(render(empty, 15, TODAY), /All clear/);
  const many = book();
  for (let i = 0; i < 20; i++) many.people.push(P(`p_q${i}`, "Quiet", `Person${i}`, daysAgo(100 + i)));
  assert.match(render(flags(many, TODAY, T), 3, TODAY), /… and 18 more/);
});

const REGISTRY = new StaticRegistry([
  { name: "pipeline-tracker", domain: "crm", workflow: "pipeline-tracker", consumes: ["task.crm.review_due", "task.crm.query_requested"], produces: ["task.human.decision_requested", "task.comms.send_requested", "task.comms.telegram_reply_requested", "task.comms.mail_send_requested"], cell_contract_version: 1 },
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.human.decision_requested"], produces: [], cell_contract_version: 1 },
  { name: "courier", domain: "comms", workflow: "courier", consumes: ["task.comms.send_requested"], produces: [], cell_contract_version: 1 },
  { name: "telegram-gateway", domain: "comms", workflow: "chat", consumes: ["task.comms.telegram_reply_requested"], produces: [], cell_contract_version: 1 },
  { name: "mail-gateway", domain: "comms", workflow: "mail", consumes: ["task.comms.mail_send_requested"], produces: [], cell_contract_version: 1 },
]);

function writeBook(dir: string) {
  const b = book();
  for (const sub of ["person", "company", "assignment"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const p of b.people) writeFileSync(join(dir, "person", `${p.id}.json`), JSON.stringify(p));
  for (const c of b.companies) writeFileSync(join(dir, "company", `${c.id}.json`), JSON.stringify(c));
  for (const a of b.assignments) writeFileSync(join(dir, "assignment", `${a.id}.json`), JSON.stringify(a));
  writeFileSync(join(dir, "candidacies.json"), JSON.stringify(b.candidacies));
  writeFileSync(join(dir, "activities.json"), JSON.stringify(b.activities));
}

async function open(cellCfg: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "sc3-tracker-"));
  const dataDir = join(root, "book");
  writeBook(dataDir);
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: [], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "pipeline-tracker.json"), JSON.stringify({ dataDir, stages: STAGES, ...cellCfg }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const redate = (id: string, date: string) => {
    const path = join(dataDir, "activities.json");
    const list = JSON.parse(readFileSync(path, "utf8")) as Activity[];
    // only this promise is left open, so nothing else can explain the question
    writeFileSync(path, JSON.stringify(list.map((a) => (a.id === id ? { ...a, follow_up_date: date } : { ...a, done: true }))));
  };
  return { cell, medium, redate, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}
const payloadOf = (c: { body: string } | undefined) => (c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {});

test("a daily tick tells the owner's chat once, and turns the overdue PROMISE into one decision with a deadline", async () => {
  const f = await open({ ownerChatId: 4242 });
  const r = await f.cell.invoke({ today: TODAY }, { type: "task.crm.review_due", idempotencyKey: `tick:${TODAY}` });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered).sort(), ["human-inbox", "telegram-gateway"]);
  const tg = payloadOf(f.medium.delivery.claimNext("telegram-gateway"));
  assert.equal(tg["chat_id"], 4242);
  assert.match(String(tg["text"]), /Anna Berg — "send the proposal deck" was due/);
  const d = payloadOf(f.medium.delivery.claimNext("human-inbox"));
  assert.deepEqual(d["options"], ["done", "snooze", "drop"]);
  assert.equal(d["dueHours"], 72);
  assert.equal(f.medium.delivery.isDuplicate("human-inbox", `crm-followup:act_1:${daysAgo(5)}`), true, "the same promise is asked once, not every morning");
  assert.equal(f.medium.delivery.claimNext("human-inbox"), undefined, "an overdue NEXT ACTION is reported, not made a decision — the promise is the thing a person owns");
  f.cleanup();
});

test("with a place of the courier named, the daily message goes there and to no gateway, and a question is still answered where it came from", async () => {
  const f = await open({ place: "owner", ownerChatId: 4242, ownerEmail: "owner@example.org" });
  const r = await f.cell.invoke({ today: TODAY }, { type: "task.crm.review_due", idempotencyKey: `tick:${TODAY}` });
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered).sort(), ["courier", "human-inbox"]);
  const letter = payloadOf(f.medium.delivery.claimNext("courier"));
  assert.equal(letter["to"], "owner");
  assert.match(String(letter["text"]), /Anna Berg/);
  const q = await f.cell.invoke({ today: TODAY, text: "who went quiet?", chat_id: 77 }, { type: "task.crm.query_requested", idempotencyKey: "q:1" });
  assert.deepEqual(q.emitted.flatMap((e) => e.delivered), ["telegram-gateway"]);
  f.cleanup();
});

test("a promise moved to a new date is asked again when that date passes; the old question does not swallow it", async () => {
  const f = await open({ ownerChatId: 4242 });
  const asked = async (today: string, key: string) => (await f.cell.invoke({ today }, { type: "task.crm.review_due", idempotencyKey: key })).emitted.flatMap((e) => e.delivered).filter((d) => d === "human-inbox").length;
  assert.equal(await asked(TODAY, "d1"), 1);
  assert.equal(await asked(daysAgo(-1), "d2"), 0, "the next morning the same promise is not asked twice");
  f.redate("act_1", daysAgo(-1));
  assert.equal(await asked(daysAgo(-3), "d3"), 1);
  f.cleanup();
});

test("a question is answered to whoever asked, by e-mail here, and asks nobody to decide anything", async () => {
  const f = await open({ ownerChatId: 4242 });
  const r = await f.cell.invoke({ today: TODAY, text: "who went quiet?", reply_to: "owner@example.org", subject: "quick one", source: "mail:m1" }, { type: "task.crm.query_requested", idempotencyKey: "q:m1" });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered), ["mail-gateway"], "not the owner's chat — the person who asked");
  const m = payloadOf(f.medium.delivery.claimNext("mail-gateway"));
  assert.equal(m["to"], "owner@example.org");
  assert.match(String(m["text"]), /Gone quiet \(1\)/);
  f.cleanup();
});

test("a tick with nobody configured still leaves the list in the run record and asks the inbox — it never fails", async () => {
  const f = await open({});
  const r = await f.cell.invoke({ today: TODAY }, { type: "task.crm.review_due", idempotencyKey: `tick2:${TODAY}` });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered), ["human-inbox"]);
  f.cleanup();
});

test("today is the owner's day: after midnight in Riga it is no longer yesterday, whatever UTC says", () => {
  const ms = Date.parse("2026-09-10T22:30:00Z");
  assert.equal(localDay(ms, "Europe/Riga"), "2026-09-11");
  assert.equal(localDay(ms, "Europe/London"), "2026-09-10");
  assert.equal(localDay(ms, undefined), "2026-09-10", "no zone configured: UTC, as before");
});

test("render: a promise written as an essay is one line in the message, not the whole message", () => {
  const long = book();
  long.activities[0]!.body = "word ".repeat(2000);
  const text = render(flags(long, TODAY, T), 15, TODAY);
  assert.ok(text.length < 1500, `${text.length} characters`);
  assert.match(text, /word…" was due/);
});
