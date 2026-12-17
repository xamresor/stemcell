// The drawing half. One rule is defended here and it is the only one that matters for a page carrying
// somebody's candidates: every data value reaches the DOM through textContent, so a name or a note can
// never become markup.
//
// The store-side tests (schema, seed, the gather joins) went to crm-gather with the reading half on
// 2026-08-02. What is left needs no картотека at all — this cell never opens a card file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCrm } from "../steps/view.js";
import { keptPath, looksLikeState, readKept } from "../steps/keep.js";
import type { CrmState } from "../../../contracts/crm.js";

/** The smallest thing that is a state. The shape is contracts/crm.ts; this is one instance of it. */
const STATE = {
  generatedAt: "2026-07-18T12:00:00.000Z",
  counts: { people: 1, companies: 1, assignments: 1, activeCandidacies: 1, placed: 0, followupsDue: 0, cold: 0, retention: 0 },
  stages: ["longlist"],
  candidacies: [{ id: "c1", personId: "p1", personName: "Инга Озола", currentTitle: "CTO", assignmentId: "a1", assignmentRef: "PROJ-1", roleTitle: "CTO", clientName: "Acme", stage: "longlist", role: "candidate", coldDays: null, overdueDays: null, placed: false }],
  board: [{ stage: "longlist", items: [] }],
  followups: [],
  cold: [],
  retention: [],
  assignments: [],
  people: [],
  companies: [],
  activities: [],
} as unknown as CrmState;

test("honesty: render is read-only and never uses innerHTML for data", () => {
  const html = renderCrm(STATE, {});
  assert.ok(html.includes("const S ="), "state is embedded");
  assert.ok(!/\.innerHTML\s*=/.test(html), "no innerHTML assignment — data goes through textContent");
  assert.ok(!html.includes("addCard") && !html.includes('method="post"'), "no create/edit affordance in the view");
  // the embed must neutralise a </script> sequence if one ever appears in the data
  const withMark = renderCrm({ ...STATE, generatedAt: "</script><b>x" } as never, {});
  assert.ok(!withMark.includes("</script><b>x"), "</script> in data is escaped");
});

test("only something that IS a state is kept — the wire is not trusted to send one", () => {
  assert.equal(looksLikeState(STATE), true);
  assert.equal(looksLikeState({ hello: "world" }), false);
  assert.equal(looksLikeState(undefined), false);
  assert.equal(looksLikeState({ generatedAt: "x", counts: {} }), false, "a state has candidacies, even an empty list");
});

test("a half-written kept file is one refresh from being right, not a crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "crm-keep-"));
  const path = keptPath({ cellOut: dir } as never);
  writeFileSync(path, "{not json");
  assert.equal(readKept(path), undefined, "a person who only wanted to look at the page still gets one");
  rmSync(dir, { recursive: true, force: true });
});
