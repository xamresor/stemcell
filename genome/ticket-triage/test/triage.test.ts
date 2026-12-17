// ticket-triage through layer 2: the manifest is the real one, the model is a port a test owns, and
// nothing here spends. Ported from v2, where the same cases ran against the step engine directly.
//
// The case this cell exists for is the third one down: a ticket the draft step could not understand must
// fail STRUCTURALLY — as a field on disk the verifier reads — rather than as a claim a model makes and
// the chassis cannot check.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, complexity, makeEnvelope, parseManifest } from "@stem-cell/cell";
import { REQUIRED_DELIVERABLES } from "../steps/verify.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const manifest = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));

const FRONT = (id: string, extra = "") => `---\ntask: ${id}\ngenerated_by: test\ngenerated_at: 2026-01-01\n${extra}---\n\n`;
const CLEAR = (id: string) => FRONT(id, "clarity: clear\nopen_questions: []\n");
const BODY = (id: string, name: string, front: string) => front + `# ${name}\n\nGrounded, non-trivial content for ${id}. `.padEnd(300, "x");

/** A model that writes what the prompt told it to write. The prompt names the directory; so does verify. */
function writingModel(o: { id: string; front: (id: string) => string; only?: readonly string[]; hollow?: boolean; costUsd?: number }) {
  return {
    name: "writes-the-files",
    call: async ({ prompt }: { prompt: string }) => {
      // the model is told a path and obeys it — the same coupling a real agent has, and the reason the
      // prompt interpolates layer 2's paths instead of a field somebody has to remember to pass
      const dir = /(\/\S*out\/cells\/ticket-triage\/[^\s)]+)/.exec(prompt)?.[1];
      assert.ok(dir, "the prompt must name where to write");
      mkdirSync(dir, { recursive: true });
      for (const n of o.only ?? REQUIRED_DELIVERABLES) {
        writeFileSync(join(dir, n), o.hollow ? "TODO" : BODY(o.id, n, n === "description.md" ? o.front(o.id) : FRONT(o.id)));
      }
      return { text: '{"status":"done"}', costUsd: o.costUsd ?? 0.4 };
    },
  };
}

function fixture(model: unknown, limitUsd = 5) {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd, clock }),
    clock,
    model,
  };
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  // seeded switched off, like a playground cartridge — the target switches it on
  writeFileSync(join(root, "out", "config", "cells", "ticket-triage.json"), JSON.stringify({ enabled: true, territory: "" }));
  return {
    root,
    medium,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium: medium as never, grants: ["corpus.egress"] }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

const ask = (id: string) => ({ id, text: "checkout button does nothing" });

test("the real manifest loads: two steps, the throttles invariant 9 demands, and one declared effect", () => {
  assert.equal(complexity(manifest), 2);
  assert.equal(manifest.concurrency, 1);
  assert.ok(manifest.queue_limit && manifest.max_runs_per_hour);
  assert.deepEqual(manifest.effects, ["corpus.egress"]);
  assert.equal(manifest.steps[0]!.executor, "ai");
  assert.equal(manifest.steps[1]!.executor, "code");
  // the prompt names layer 2's paths and this deployment's config, not fields somebody must remember
  assert.match(manifest.steps[0]!.prompt!, /\{\{paths\.cellOut\}\}/);
  assert.match(manifest.steps[0]!.prompt!, /\{\{config\.territory\}\}/);
});

test("happy path: a clear ticket → draft → verify → ok, and the cost is what was actually spent", async () => {
  const f = fixture(writingModel({ id: "T-2404", front: CLEAR, costUsd: 0.9 }));
  const receipt = await (await f.open()).invoke(ask("T-2404"), { idempotencyKey: "ticket-triage:T-2404" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.costUsd, 0.9);
  assert.deepEqual(receipt.steps.map((s) => s.name), ["draft", "verify"]);
  assert.equal(receipt.evidence.length, REQUIRED_DELIVERABLES.length);
  assert.equal(f.medium.journal.read({ cell: "ticket-triage" }).length, 2);
  f.cleanup();
});

test("an unclear ticket is flagged structurally — needs_human even with perfect files", async () => {
  const f = fixture(writingModel({ id: "T-9", front: (id) => FRONT(id, 'clarity: unclear\nopen_questions:\n  - "which page is broken?"\n') }));
  const receipt = await (await f.open()).invoke(ask("T-9"), { idempotencyKey: "ticket-triage:T-9" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /flagged unclear/);
  f.cleanup();
});

test("open questions alone force needs_human, even when the ticket was called clear", async () => {
  const f = fixture(writingModel({ id: "T-8", front: (id) => FRONT(id, 'clarity: clear\nopen_questions:\n  - "confirm scope"\n') }));
  const receipt = await (await f.open()).invoke(ask("T-8"), { idempotencyKey: "ticket-triage:T-8" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /open question/);
  f.cleanup();
});

test("THE review bug, dead: the model says done and wrote one file of three", async () => {
  const f = fixture(writingModel({ id: "T-11", front: CLEAR, only: ["description.md"] }));
  const receipt = await (await f.open()).invoke(ask("T-11"), { idempotencyKey: "ticket-triage:T-11" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /technical-plan\.md/);
  f.cleanup();
});

test("hollow deliverables are caught at the size, frontmatter and stub floor", async () => {
  const f = fixture(writingModel({ id: "T-12", front: CLEAR, hollow: true }));
  const receipt = await (await f.open()).invoke(ask("T-12"), { idempotencyKey: "ticket-triage:T-12" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error!, /suspiciously small/);
  f.cleanup();
});

test("anabiosis, not overdraft: an exhausted pool refuses BEFORE the model is called", async () => {
  let called = 0;
  const model = { name: "counting", call: async () => { called++; return { text: "", costUsd: 0 }; } };
  // the pool is smaller than one run's cap, so the lease cannot be granted at all
  const f = fixture(model, 0.1);
  const receipt = await (await f.open()).invoke(ask("T-13"), { idempotencyKey: "ticket-triage:T-13" });

  // v2 recorded this as needs_human. In v3 a refusal is its own status: the cell is not broken and
  // nobody needs to look at it — it declined, and the message stays claimable for later.
  assert.equal(receipt.status, "refused");
  assert.match(receipt.error!, /budget refused/);
  assert.equal(called, 0, "not a cent left the building");
  f.cleanup();
});

test("identity is the ticket, not the text: the same ticket re-seeded after an edit is one piece of work", async () => {
  const f = fixture(writingModel({ id: "T-7", front: CLEAR }));
  const cell = await f.open();
  const seed = (text: string) =>
    cell.offer(
      makeEnvelope({
        type: "task.triage.ticket_received",
        payload: { id: "T-7", text },
        source: "seed",
        // the ticket IS the identity — not the folder, not the wording
        idempotencyKey: "ticket-triage:T-7",
        now: () => Date.parse("2026-08-01T06:00:00.000Z"),
      }),
    );
  const first = seed("checkout button does nothing");
  const second = seed("checkout button does nothing (edited)");

  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false, "editing the text does not make it a different ticket");
  assert.match(second.reason!, /already seen/);
  f.cleanup();
});
