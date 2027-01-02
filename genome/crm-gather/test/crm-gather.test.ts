// crm-gather reads a JSON card store only — so the whole cell is testable against a synthetic
// картотека on disk. Covers: the V1 schema validators, the seed's integrity, and the gather joins +
// derived panels (overdue / cold / retention).
//
// These are v2's tests, and they came over unedited a second time on 2026-08-02 when the reading half
// was cut out of crm-view — which is the claim docs/LAYERS.md §Replacing v2 makes: a test that cannot
// move without being rewritten means the design moved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePerson, validateCandidacy, validateActivity, validateStore, STAGES } from "../steps/schema.js";
import { buildStore, writeStore } from "./seed.js";
import { gather } from "../steps/gather.js";

const NOW = Date.parse("2026-07-18T12:00:00Z"); // fixed clock → deterministic overdue/cold math

function seededDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crm-"));
  writeStore(dir, buildStore(NOW));
  return dir;
}

test("schema: validators reject missing/invalid and accept a good record", () => {
  assert.equal(validatePerson({} as never).ok, false);
  assert.equal(validateCandidacy({ id: "x", person_id: "p", assignment_id: "a", role_on_mandate: "candidate", stage: "Nope" as never }).ok, false);
  assert.equal(validateActivity({ id: "x", type: "call", body: "hi", date: "2026-01-01", parent_type: "candidacy", parent_id: "c" }).ok, true);
  // stage must be a real stage
  const badStage = validateCandidacy({ id: "1", person_id: "p", assignment_id: "a", role_on_mandate: "candidate", stage: "Interviewing" as never });
  assert.ok(badStage.errors.some((e) => e.includes("stage")));
});

test("seed: the synthetic store passes full schema + referential integrity", () => {
  const v = validateStore(buildStore(NOW));
  assert.deepEqual(v.errors, []);
  assert.equal(v.ok, true);
});

test("gather: joins candidacy → person/assignment/client names (not raw ids)", () => {
  const dir = seededDir();
  const s = gather({ dataDir: dir, nowMs: NOW });
  const cd = s.candidacies.find((c) => c.id === "cd_1")!;
  assert.equal(cd.personName, "Andris Kalniņš");
  assert.equal(cd.assignmentRef, "BCG-CFO-01");
  assert.equal(cd.roleTitle, "Chief Financial Officer");
  assert.equal(cd.clientName, "Baltic Capital Group");
});

test("gather: board is grouped by the canonical stage order, disqualified excluded", () => {
  const s = gather({ dataDir: seededDir(), nowMs: NOW });
  assert.deepEqual(s.board.map((b) => b.stage), [...STAGES]);
  // cd_5 is disqualified ("Not interested") → must not appear on the board
  assert.ok(!s.board.some((col) => col.items.some((i) => i.id === "cd_5")));
});

test("gather: overdue next-action, cold candidacies, and retention are computed", () => {
  const s = gather({ dataDir: seededDir(), nowMs: NOW, coldDays: 14, retentionHorizonDays: 60 });
  // cd_1 has next_action_date 2 days in the past → overdue
  assert.ok((s.candidacies.find((c) => c.id === "cd_1")!.overdueDays ?? 0) > 0);
  // cd_3 last activity 20d ago while active → cold
  assert.ok(s.cold.some((c) => c.id === "cd_3"));
  // a person flagged retention_review must surface
  assert.ok(s.retention.some((r) => r.personId === "p_ratniece" && r.review));
  // do-not-contact person surfaces in retention with the flag
  assert.ok(s.retention.some((r) => r.personId === "p_krastins" && r.doNotContact));
  // follow-ups include at least one overdue
  assert.ok(s.followups.some((f) => f.overdueDays > 0));
});

// The honesty test for the PAGE moved to crm-view with the page itself on 2026-08-02.

test("gather: a person without a gdpr block is a gap, and a gap never stops the refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "crm-"));
  const store = buildStore(NOW);
  const { gdpr: _, ...bare } = store.people[0]!;
  writeStore(dir, { ...store, people: [bare as (typeof store.people)[number], ...store.people.slice(1)] });
  const whole = gather({ dataDir: seededDir(), nowMs: NOW });
  const s = gather({ dataDir: dir, nowMs: NOW });
  assert.equal(s.candidacies.length, whole.candidacies.length);
  assert.ok(!s.retention.some((r) => r.personId === bare.id), "no date to forget by is known, so none is shown");
});
