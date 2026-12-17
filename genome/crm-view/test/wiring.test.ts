// The drawing half through layer 2, and the one behaviour the cut of 2026-08-02 introduced: this cell
// draws what it was SENT, and says so plainly when it has been sent nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, parseManifest } from "@stem-cell/cell";
import type { CrmState } from "../../../contracts/crm.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-07-18T12:00:00Z");

const STATE = {
  generatedAt: new Date(NOW).toISOString(),
  counts: { people: 2, companies: 1, assignments: 1, activeCandidacies: 1, placed: 0, followupsDue: 0, cold: 0, retention: 0 },
  stages: ["longlist"],
  candidacies: [{ id: "c1", personId: "p1", personName: "Andris Kalniņš", currentTitle: "CTO", assignmentId: "a1", assignmentRef: "PROJ-1", roleTitle: "CTO", clientName: "Acme", stage: "longlist", role: "candidate", coldDays: null, overdueDays: null, placed: false }],
  board: [{ stage: "longlist", items: [] }],
  followups: [],
  cold: [],
  retention: [],
  assignments: [],
  people: [],
  companies: [],
  activities: [],
} as unknown as CrmState;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-crmview-"));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  return { root, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("the manifest is a storefront: it draws, it never writes, and it opens no card file", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, [], "a view that writes is a second writer, and then two things own the truth");
  assert.deepEqual(m.consumes, ["task.crm.gathered"], "it is handed the state it draws");
  assert.deepEqual(m.effects, []);
  assert.ok(!("port" in m.serve!), "the door owns the port, not the cartridge — and since 3.x the manifest type has no such field at all");
  assert.equal(m.health, undefined, "the card store is crm-gather's deployment fact since 2026-08-02");
  assert.ok(!m.needs.includes("model"), "born terminally differentiated — nothing here can spend");
  const home = m.serve!.routes.find((r) => r.path === "/")!;
  assert.equal(home.max_age_ms, undefined, "a render is one file read now; throttling it only makes the page staler");
});

// The failure this replaces: an empty table reads as "no candidates", which is a different and much
// worse sentence than "the refresh has not run yet".
test("a page that has been sent nothing says so, rather than showing an empty картотека", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });
  const receipt = await cell.render({}, "tick:cold");

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const html = readFileSync(receipt.evidence.find((p) => p.endsWith(".html"))!, "utf8");
  assert.match(html, /ещё не собрана/);
  assert.match(html, /Это не «нет кандидатов»/);
  f.cleanup();
});

test("a gathered state is drawn, kept, and still there on the next reload", async () => {
  const f = fixture();
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: f.root, medium: f.medium });

  const sent = await cell.invoke(STATE as unknown as Record<string, unknown>, { idempotencyKey: "gathered:1" });
  assert.equal(sent.status, "ok", sent.error ?? "");
  const html = readFileSync(sent.evidence.find((p) => p.endsWith(".html"))!, "utf8");
  assert.match(html, /Andris Kaln/, "the joins came over the wire already done");

  // …and a reload after it, with no envelope at all: the whole point of keeping the state.
  const reload = await cell.render({}, "tick:reload");
  const again = readFileSync(reload.evidence.find((p) => p.endsWith(".html"))!, "utf8");
  assert.match(again, /Andris Kaln/, "a reload costs nothing and shows the last state");
  const state = JSON.parse(readFileSync(reload.evidence.find((p) => p.endsWith("crm.json"))!, "utf8")) as { counts: { people: number } };
  assert.equal(state.counts.people, 2);
  f.cleanup();
});
