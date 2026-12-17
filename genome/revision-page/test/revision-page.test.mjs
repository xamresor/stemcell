import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { renderRevision } from "../steps/draw.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const REGISTRY = new StaticRegistry([
  { name: "revision-page", domain: "revision", workflow: "revision-page", consumes: ["task.revision.manifested", "task.revision.audited", "task.human.decided"], produces: ["task.revision.submitted"], cell_contract_version: 1 },
  { name: "revision-manifest", domain: "revision", workflow: "revision-manifest", consumes: ["task.revision.submitted"], produces: [], cell_contract_version: 1 },
]);

test("the manifest: a page with one door out — the owner's text onto the wire — and a tab", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, ["task.revision.submitted"]);
  assert.deepEqual(m.effects, []);
  assert.ok(!m.needs.includes("model"));
  assert.equal(m.ui?.tab, "Ревизия");
  assert.ok(m.serve.routes.some((r) => r.kind === "emit" && r.type === "task.revision.submitted"), "the button is an emit route, not a private door");
});

test("the page remembers the manifest, then the audit, then each decision — and draws them", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-revpage-"));
  const clock = fixedClock(Date.parse("2026-09-10T10:00:00Z"));
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const page = () => readFileSync(join(root, "out", "cells", "revision-page", "revision.html"), "utf8");

  const empty = await cell.render({}, "r0");
  assert.equal(empty.status, "ok", empty.error ?? "");
  assert.match(page(), /требований пока нет/);

  const rows = [{ id: "R01", quote: "who went quiet", requirement: "A weekly message lists contacts gone quiet.", implicit: false }, { id: "R02", quote: "invoices", requirement: "Invoices are sent.", implicit: false }];
  const m = await cell.invoke({ version: 3, by: "owner", text: "tell me who went quiet; invoices", rows, problems: [], redactions: [{ kind: "PASSWORD", count: 1 }] }, { type: "task.revision.manifested", idempotencyKey: "m3" });
  assert.equal(m.status, "ok", m.error ?? "");
  assert.match(page(), /версия 3/);
  assert.match(page(), /«who went quiet»/);
  assert.match(page(), /скрыты секреты: PASSWORD ×1/);
  assert.match(page(), /аудита ещё не было/);

  const a = await cell.invoke({ version: 3, verdicts: [{ id: "R01", status: "covered", by: ["weekly-digest"], why: "exists" }, { id: "R02", status: "missing", by: [], why: "nothing bills" }], proposals: [{ kind: "forge", name: "invoice-sender", domain: "billing", workflow: "invoice", consumes: ["task.billing.invoice_requested"], produces: ["task.comms.mail_send_requested"], purpose: "send invoices", for: ["R02"], decision: "revision:3:1" }], problems: [], counts: { covered: 1, partial: 0, missing: 1, proposals: 1 } }, { type: "task.revision.audited", idempotencyKey: "a3" });
  assert.equal(a.status, "ok", a.error ?? "");
  assert.match(page(), /покрыто 1/);
  assert.match(page(), /cell-page\/\?cell=weekly-digest/, "a covering cell links to its anatomy");
  assert.match(page(), /invoice-sender/);
  assert.match(page(), /ждёт визы/);

  const d = await cell.invoke({ id: "revision:3:1", chose: "approve", decidedBy: "owner" }, { type: "task.human.decided", idempotencyKey: "d1" });
  assert.equal(d.status, "ok", d.error ?? "");
  assert.match(page(), /approve/);
  assert.doesNotMatch(page(), /ждёт визы/);

  // an audit for another version is not this page's
  const stale = await cell.invoke({ version: 2, verdicts: [], proposals: [], counts: { covered: 9 } }, { type: "task.revision.audited", idempotencyKey: "a2" });
  assert.equal(stale.status, "ok");
  assert.doesNotMatch(page(), /покрыто 9/);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("renderRevision escapes what the owner wrote", () => {
  const html = renderRevision({ version: 1, text: "<script>alert(1)</script>", rows: [], audit: null, decisions: {} });
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;/);
});
