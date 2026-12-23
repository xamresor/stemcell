import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, writeRunRecord } from "@stem-cell/cell";
import { parseAudit, type Audit } from "../steps/verify-step.js";
import type { GatherOut } from "../steps/gather-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-09-10T10:00:00Z");

const ROWS = [
  { id: "R01", quote: "a note by e-mail becomes a card", requirement: "An e-mailed note creates a card.", implicit: false },
  { id: "R02", quote: "who went quiet", requirement: "A weekly message lists contacts gone quiet.", implicit: false },
  { id: "R03", quote: "a board of opportunities", requirement: "A board shows opportunities by stage.", implicit: false },
  { id: "R04", quote: "invoices are sent", requirement: "Invoices are generated and sent.", implicit: false },
];
const G: GatherOut = {
  sent: 4, version: 1, rows: ROWS, rowsText: "", cells: [], cellsText: "", scheduleText: "",
  catalog: [
    { name: "contact-intake", consumes: ["task.crm.record_requested"], produces: ["task.crm.recorded"], enabled: true },
    { name: "weekly-digest", consumes: ["task.crm.week_due"], produces: ["task.comms.mail_send_requested"], enabled: true },
    { name: "crm-view", consumes: ["task.crm.gathered"], produces: [], enabled: true },
  ],
};

test("the manifest: audits with a model, decides nothing itself, never wakes itself", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.consumes, ["task.revision.manifested"], "only the manifest — not its own aftermath");
  assert.ok(m.produces.includes("task.human.decision_requested"));
  assert.ok(!m.produces.includes("task.cell.build_requested"), "a build request can only be born in the inbox, after a person chose it");
  assert.deepEqual(m.steps.map((s) => `${s.name}:${s.executor}`), ["gather:code", "judge:ai", "verify:code"]);
});

test("parseAudit: verdicts must name real cells; forge must be a new, non-duplicate contract; amend/retire must name existing cells", () => {
  const answer = [
    JSON.stringify({ id: "R01", status: "covered", by: ["contact-intake"], why: "the writer takes a record request" }),
    JSON.stringify({ id: "R02", status: "partial", by: ["weekly-digest"], why: "exists but never ran here" }),
    JSON.stringify({ id: "R03", status: "covered", by: ["ghost-cell"], why: "…" }), // → missing, with a problem
    JSON.stringify({ id: "R04", status: "missing", by: [], why: "nothing bills" }),
    JSON.stringify({ id: "R09", status: "covered", by: ["crm-view"], why: "invented row" }),
    JSON.stringify({ proposal: "amend", cell: "weekly-digest", for: ["R02"], what: "schedule task.crm.week_due on this machine" }),
    JSON.stringify({ proposal: "forge", name: "invoice-sender", domain: "billing", workflow: "invoice", consumes: ["task.billing.invoice_requested"], produces: ["task.comms.mail_send_requested"], purpose: "draft and send an invoice", for: ["R04"] }),
    JSON.stringify({ proposal: "forge", name: "Bad Name", domain: "x", workflow: "x", consumes: ["task.a.b"], produces: ["task.a.c"], purpose: "x", for: ["R04"] }),
    JSON.stringify({ proposal: "forge", name: "contact-intake-2", domain: "crm", workflow: "w", consumes: ["task.crm.record_requested"], produces: ["task.crm.recorded"], purpose: "dup", for: ["R01"] }),
    JSON.stringify({ proposal: "retire", cell: "nobody", for: [], what: "not needed" }),
  ].join("\n");
  const a: Audit = parseAudit(answer, G);
  assert.deepEqual(a.verdicts.map((v) => `${v.id}:${v.status}`), ["R01:covered", "R02:partial", "R03:missing", "R04:missing"]);
  assert.deepEqual(a.proposals.map((p) => (p.kind === "forge" ? `forge:${p.name}` : `${p.kind}:${p.cell}`)), ["amend:weekly-digest", "forge:invoice-sender"]);
  assert.ok(a.problems.some((p) => p.includes("ghost-cell")));
  assert.ok(a.problems.some((p) => p.includes("never sent: R09")));
  assert.ok(a.problems.some((p) => p.includes("kebab-case")));
  assert.ok(a.problems.some((p) => p.includes("contact-intake already takes and gives exactly that")));
  assert.ok(a.problems.some((p) => p.includes('"nobody" is not a cell')));
});

const REGISTRY = new StaticRegistry([
  { name: "revision-audit", domain: "revision", workflow: "revision-audit", consumes: ["task.revision.manifested"], produces: ["task.human.decision_requested", "task.revision.audited"], cell_contract_version: 1 },
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.human.decision_requested"], produces: ["task.cell.build_requested"], cell_contract_version: 1 },
  { name: "revision-page", domain: "revision", workflow: "revision-page", consumes: ["task.revision.audited"], produces: [], cell_contract_version: 1 },
]);
class ScriptedModel implements ModelPort {
  name = "scripted"; calls: ModelCall[] = [];
  constructor(private readonly answer: string) {}
  async call(c: ModelCall): Promise<ModelResult> { this.calls.push(c); return { text: this.answer, costUsd: 0.05 }; }
}
const payloadOf = (c: { body: string } | undefined) => (c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {});

test("through layer 2: the REAL catalogue is gathered with run counts, and a forge proposal becomes an inbox decision carrying the smith's request and the visa", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-audit-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "office.json"), JSON.stringify({ enabled: false }));
  writeRunRecord(join(root, "runs", "contact-intake"), { cell: "contact-intake", task: "crm-record:x", workflow: "contact-intake", outcome: "ok", body: "ok" }, "k1", NOW - 1000);
  writeRunRecord(join(root, "runs", "contact-intake"), { cell: "contact-intake", task: "crm-record:y", workflow: "contact-intake", outcome: "needs_human", body: "hm" }, "k2", NOW - 2000);

  const answer = [
    JSON.stringify({ id: "R01", status: "covered", by: ["contact-intake"], why: "writer exists and ran" }),
    JSON.stringify({ id: "R02", status: "covered", by: ["weekly-digest"], why: "exists" }),
    JSON.stringify({ id: "R03", status: "covered", by: ["crm-view"], why: "board" }),
    JSON.stringify({ id: "R04", status: "missing", by: [], why: "nothing bills" }),
    JSON.stringify({ proposal: "forge", name: "invoice-sender", domain: "billing", workflow: "invoice", consumes: ["task.billing.invoice_requested"], produces: ["task.comms.mail_send_requested"], purpose: "draft and send an invoice", for: ["R04"] }),
    JSON.stringify({ proposal: "amend", cell: "weekly-digest", for: ["R02"], what: "make sure task.crm.week_due is scheduled" }),
  ].join("\n");
  const model = new ScriptedModel(answer);
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock, model };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const r = await cell.invoke({ version: 1, by: "owner", text: "…", rows: ROWS }, { type: "task.revision.manifested", idempotencyKey: "man:1" });
  assert.equal(r.status, "ok", r.error ?? "");

  const prompt = model.calls[0]!.prompt;
  assert.ok(prompt.includes("## contact-intake"), "the real genome was read");
  assert.ok(prompt.includes("what it is for: Writes into your contact book"), "a cell's purpose travels — contracts alone made the model miss the board (live run 2026-09-10)");
  assert.ok(prompt.includes("runs: ok 1 · failed 0 · needs_human 1"), "run outcomes are COUNTED, never shown");
  assert.ok(!prompt.includes("## office"), "a cell switched off in this deployment is not audited");
  assert.ok(prompt.includes("task.crm.review_due"), "the schedule is part of the picture");
  assert.ok(prompt.includes("«a note by e-mail becomes a card»"), "the owner's words travel");

  const delivered = r.emitted.flatMap((e) => e.delivered).sort();
  assert.deepEqual(delivered, ["human-inbox", "human-inbox", "revision-page"]);
  const first = payloadOf(medium.delivery.claimNext("human-inbox"));
  assert.match(String(first["title"]), /Выковать «invoice-sender»/);
  const subject = first["subject"] as Record<string, unknown>;
  assert.equal(subject["consumes"], "task.billing.invoice_requested", "the smith reads a comma string");
  assert.deepEqual(subject["emitOn"], { option: "approve", type: "task.cell.build_requested" }, "the visa: approve → build request, from the inbox only");
  const second = payloadOf(medium.delivery.claimNext("human-inbox"));
  assert.match(String(second["title"]), /Поправить «weekly-digest»/);
  assert.equal((second["subject"] as Record<string, unknown>)["emitOn"], undefined, "an amend is recorded, not yet acted on");
  assert.ok(existsSync(join(root, "out", "cells", "revision-audit", "audits", "1.md")));
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});
