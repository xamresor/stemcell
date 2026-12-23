// weekly-digest: the week's facts computed and the model's prose checked against them, through layer 2.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import type { Activity, Assignment, Candidacy, Company, Person } from "../../../contracts/crm.js";
import { localDay, weekFacts } from "../steps/collect-step.js";
import { inspectDigest, strangersIn, parseDigest } from "../steps/verify-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const TODAY = "2026-09-14";
const NOW = Date.parse(`${TODAY}T06:00:00Z`);
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);
const stamp = (n: number) => `${daysAgo(n)}T12:00:00.000Z`;
const gdpr = (last: string) => ({ legal_basis: "legitimate_interest", source_of_data: "owner_note", outcome_status: "active", last_contact_date: last, delete_after: "2029-01-01" });
const P = (id: string, first: string, last: string, created: number, lastContact: number, o: Partial<Person> = {}): Person => ({ id, first_name: first, last_name: last, emails: [], phones: [], skills: [], tags: [], status: "active", gdpr: gdpr(daysAgo(lastContact)), created: stamp(created), updated: stamp(created), ...o });

function book() {
  const companies: Company[] = [
    { id: "co_unicef", name: "UNICEF Geneva", status: "client", created: stamp(300), updated: stamp(300) },
    { id: "co_kpmg", name: "KPMG", status: "prospect", created: stamp(2), updated: stamp(2) }, // new this week
  ];
  const people: Person[] = [
    P("p_anna", "Anna", "Berg", 40, 3, { current_company_id: "co_unicef", current_title: "Staff Development Officer" }),
    P("p_tom", "Tom", "Reed", 2, 2, { current_company_id: "co_kpmg", current_title: "Partner" }), // new this week
    P("p_ryan", "Ryan", "Baum", 400, 120), // quiet
  ];
  const assignments: Assignment[] = [
    { id: "as_ws", ref: "UNICEF-WS", role_title: "Q1 engagement workshop", client_company_id: "co_unicef", client_contact_ids: ["p_anna"], engagement_type: "training", status: "open", target_company_ids: [], opened: daysAgo(30) },
    { id: "as_kp", ref: "KPMG-TALK", role_title: "Partner offsite keynote", client_company_id: "co_kpmg", client_contact_ids: ["p_tom"], engagement_type: "speaking", status: "open", target_company_ids: [], opened: daysAgo(2) }, // new
  ];
  const candidacies: Candidacy[] = [
    { id: "cd_anna", person_id: "p_anna", assignment_id: "as_ws", role_on_mandate: "candidate", stage: "Proposal", last_activity_at: daysAgo(3), created: stamp(30), updated: stamp(3) },
    { id: "cd_tom", person_id: "p_tom", assignment_id: "as_kp", role_on_mandate: "candidate", stage: "Enquiry", last_activity_at: daysAgo(2), created: stamp(2), updated: stamp(2) },
  ];
  const activities: Activity[] = [
    { id: "a1", type: "stage_move", body: "Call → Proposal", date: stamp(3), parent_type: "candidacy", parent_id: "cd_anna" },
    { id: "a2", type: "email", body: "sent the proposal deck", date: stamp(3), parent_type: "candidacy", parent_id: "cd_anna", follow_up_date: daysAgo(1), done: false }, // overdue by 1
    { id: "a3", type: "meeting", body: "met Tom at the summit", date: stamp(2), parent_type: "candidacy", parent_id: "cd_tom" },
  ];
  return { people, companies, assignments, candidacies, activities };
}
const STAGES = ["Enquiry", "Call", "Proposal", "Agreed", "Delivered"];
const O = { windowDays: 7, quietDays: 90, terminalStage: "Delivered" };

test("the manifest: a model that is never the last word, one effect, one occasion", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.steps.map((s) => `${s.name}:${s.executor}`), ["collect:code", "reflect:ai", "verify:code"]);
  assert.deepEqual(m.effects, ["corpus.egress"]);
  assert.deepEqual(m.consumes, ["task.crm.week_due"]);
  assert.equal(m.steps[1]!.when, "state.collect.hasAny > 0", "an empty week costs nothing");
});

test("collect: the week's facts are complete and every number is born in code", () => {
  const f = weekFacts(book(), TODAY, O);
  assert.deepEqual(f.newPeople, ["Tom Reed, Partner (KPMG)"]);
  assert.deepEqual(f.newOrganisations, ["KPMG"]);
  assert.deepEqual(f.newOpportunities, ["Partner offsite keynote — KPMG (speaking)"]);
  assert.deepEqual(f.moves, ["Anna Berg — Q1 engagement workshop: Call → Proposal"]);
  assert.equal(f.overdue.length, 1);
  assert.match(f.overdue[0]!, /Anna Berg — "sent the proposal deck", due .* \(1d overdue\)/);
  assert.deepEqual(f.quiet.map((q) => q.split(" — ")[0]), ["Ryan Baum"]);
  assert.equal(f.open, 2);
  assert.match(f.headline, /new people: 1\nnew opportunities: 1\nstage moves: 1\noverdue promises: 1\ngone quiet: 1/);
  assert.ok(f.hasAny > 0);
  assert.ok(f.allowedNames.includes("kpmg") && f.allowedNames.includes("anna berg"));
});

const GOOD = [
  "One new person and one new opportunity came in this week; 1 stage move, 1 overdue promise, 1 person gone quiet.",
  "The book holds 3 people and 2 open opportunities.",
  "New this week: Tom Reed, Partner at KPMG — Partner offsite keynote (speaking).",
  "Moved: Anna Berg — Q1 engagement workshop, Call → Proposal.",
  "Needs you: Anna Berg — you promised the proposal deck, 1 day overdue. Ryan Baum has gone quiet since June.",
  "Three things to do: send Anna Berg the deck today; write Tom Reed to fix a date for the call; a short note to Ryan Baum.",
  "Not covered: nothing outside the cards.",
].join("\n");

test("verify: a faithful digest passes; an invented name, a missing figure or a stub is refused", () => {
  const f = weekFacts(book(), TODAY, O);
  assert.deepEqual(inspectDigest({ digest: GOOD, mentions: ["Anna Berg", "Tom Reed", "KPMG", "Ryan Baum"] }, f, 200), []);
  assert.ok(inspectDigest({ digest: GOOD, mentions: ["Anna Berg", "Megan Moritz"] }, f, 200).some((p) => p.includes("Megan Moritz")));
  assert.ok(inspectDigest({ digest: GOOD.replace(/\b1\b/g, "several"), mentions: [] }, f, 200).some((p) => p.includes("headline figure")));
  assert.ok(inspectDigest({ digest: "TODO write digest", mentions: [] }, f, 200).length >= 2);
  assert.equal(parseDigest("```json\n" + JSON.stringify({ digest: "a\\nb", mentions: [] }) + "\n```")?.digest, "a\nb");
});

const REGISTRY = new StaticRegistry([
  { name: "weekly-digest", domain: "crm", workflow: "weekly-digest", consumes: ["task.crm.week_due"], produces: ["task.comms.send_requested", "task.comms.telegram_reply_requested", "task.comms.mail_send_requested"], cell_contract_version: 1 },
  { name: "courier", domain: "comms", workflow: "courier", consumes: ["task.comms.send_requested"], produces: [], cell_contract_version: 1 },
  { name: "telegram-gateway", domain: "comms", workflow: "chat", consumes: ["task.comms.telegram_reply_requested"], produces: [], cell_contract_version: 1 },
  { name: "mail-gateway", domain: "comms", workflow: "mail", consumes: ["task.comms.mail_send_requested"], produces: [], cell_contract_version: 1 },
]);
class ScriptedModel implements ModelPort {
  name = "scripted"; calls: ModelCall[] = [];
  constructor(private readonly answer: string) {}
  async call(c: ModelCall): Promise<ModelResult> { this.calls.push(c); return { text: this.answer, costUsd: 0.02 }; }
}
function writeBook(dir: string, b = book()) {
  for (const sub of ["person", "company", "assignment"]) mkdirSync(join(dir, sub), { recursive: true });
  for (const p of b.people) writeFileSync(join(dir, "person", `${p.id}.json`), JSON.stringify(p));
  for (const c of b.companies) writeFileSync(join(dir, "company", `${c.id}.json`), JSON.stringify(c));
  for (const a of b.assignments) writeFileSync(join(dir, "assignment", `${a.id}.json`), JSON.stringify(a));
  writeFileSync(join(dir, "candidacies.json"), JSON.stringify(b.candidacies));
  writeFileSync(join(dir, "activities.json"), JSON.stringify(b.activities));
}
async function run(model: ModelPort, empty = false, set: object = {}) {
  const root = mkdtempSync(join(tmpdir(), "sc3-digest-"));
  const dataDir = join(root, "book");
  if (empty) mkdirSync(dataDir, { recursive: true }); else writeBook(dataDir);
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "weekly-digest.json"), JSON.stringify({ dataDir, stages: STAGES, ownerChatId: 4242, ownerEmail: "owner@example.org", ...set }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock, model };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({ today: TODAY }, { type: "task.crm.week_due", idempotencyKey: `week:${TODAY}:${Math.random()}` });
  return { receipt, root, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("through layer 2: facts go to the model, the digest is checked, written to disk and sent both ways", async () => {
  const model = new ScriptedModel(JSON.stringify({ digest: GOOD.replace(/\n/g, "\\n"), mentions: ["Anna Berg", "Tom Reed", "KPMG", "Ryan Baum"] }));
  const { receipt, root, cleanup } = await run(model);
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.ok(model.calls[0]!.prompt.includes("new people: 1"), "the headline numbers were GIVEN, not asked for");
  assert.ok(model.calls[0]!.prompt.includes("- Ryan Baum"), "and the names it may use");
  const file = join(root, "out", "cells", "weekly-digest", "digests", `${TODAY}.md`);
  assert.ok(existsSync(file), "the digest is on disk — evidence, not a claim");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered).sort(), ["mail-gateway", "telegram-gateway"]);
  cleanup();
});

test("with a place of the courier named, the digest goes there and to no gateway", async () => {
  const model = new ScriptedModel(JSON.stringify({ digest: GOOD.replace(/\n/g, "\\n"), mentions: ["Anna Berg", "Tom Reed", "KPMG", "Ryan Baum"] }));
  const { receipt, cleanup } = await run(model, false, { place: "owner" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.deepEqual(receipt.emitted.flatMap((e) => e.delivered), ["courier"]);
  cleanup();
});

test("through layer 2: a digest that names somebody not in the book is refused and reaches nobody", async () => {
  const model = new ScriptedModel(JSON.stringify({ digest: GOOD.replace(/\n/g, "\\n"), mentions: ["Anna Berg", "Megan Moritz"] }));
  const { receipt, cleanup } = await run(model);
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error ?? "", /Megan Moritz/);
  assert.deepEqual(receipt.emitted, []);
  cleanup();
});

test("an empty week never calls the model", async () => {
  const model = new ScriptedModel("{}");
  const { receipt, cleanup } = await run(model, true);
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(model.calls.length, 0);
  assert.equal(receipt.steps.find((s) => s.name === "reflect")?.status, "skipped");
  cleanup();
});

test("today is the owner's day: after midnight in Riga it is no longer yesterday, whatever UTC says", () => {
  const ms = Date.parse("2026-09-10T22:30:00Z");
  assert.equal(localDay(ms, "Europe/Riga"), "2026-09-11");
  assert.equal(localDay(ms, "Europe/London"), "2026-09-10");
  assert.equal(localDay(ms, undefined), "2026-09-10", "no zone configured: UTC, as before");
});

test("a name in the text that the model did not list is pointed out to the owner", () => {
  const f = weekFacts(book(), TODAY, O);
  const strangers = (line: string) => strangersIn(`${GOOD}\n${line}`, f);
  assert.deepEqual(strangers("Megan Moritz wants a call."), ["Megan Moritz"], "also as the first words of a line");
  assert.deepEqual(strangers("Tell Anna about Megan Moritz."), ["Megan Moritz"]);
  assert.deepEqual(strangers("Ask Anna Moritz."), ["Anna Moritz"]);
  for (const honest of ["Three Things To Do: call Tom Reed.", "Send Anna Berg the deck — Write Ryan Baum.", "KPMG Partner Tom Reed waits.", "Напиши Anna Berg.", "On Monday Anna Berg expects the deck."]) assert.deepEqual(strangers(honest), [], honest);
});

test("through layer 2: a digest with an unexplained pair of capitals is sent with a warning, not thrown away", async () => {
  const model = new ScriptedModel(JSON.stringify({ digest: `${GOOD}\nSend the deck before Christmas Eve.`, mentions: ["Anna Berg"] }));
  const { receipt, root, cleanup } = await run(model);
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.emitted.length, 2);
  assert.match(readFileSync(join(root, "out", "cells", "weekly-digest", "digests", `${TODAY}.md`), "utf8"), /Not found in your cards.*Christmas Eve/);
  cleanup();
});
