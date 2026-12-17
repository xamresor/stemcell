// R7 — the forge reads SHAPE, not content — and this file is the difference between that being a rule and
// being prose. Until the filter existed, "we are careful with client data" was a sentence in a document.
//
// The mechanism is blunt on purpose: a cell cannot be trusted to redact itself, because a step that is
// careful today is one refactor away from not being. So the redaction happens in layer 2, at the moment a
// prompt is built, and the counts travel with the result so a test can prove the filter was not skipped.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock, type Medium } from "@stem-cell/medium";
import { Cell } from "../src/runtime.js";
import { parseManifest } from "../src/manifest.js";
import { redactState, renderShape, shapeOf } from "../src/recon.js";

/** What recon actually comes back with: a client's real table, rows and all. */
const RECON = {
  table: "customers",
  columns: [
    { name: "email", type: "varchar" },
    { name: "phone", type: "varchar" },
  ],
  rows: [
    { email: "ozola@example.lv", phone: "+371 2000 0000", balance: 4210.5 },
    { email: "berzins@example.lv", phone: "+371 2000 0001", balance: 17.0 },
  ],
  total: 12400,
};

test("a field NAME is shape; a value in it never is", () => {
  const { shape, dropped } = shapeOf(RECON);
  const drawn = renderShape(shape);
  // the structure a person plans work from
  assert.match(drawn, /table:/);
  assert.match(drawn, /columns: \[2 ×/);
  assert.match(drawn, /email: <string, \d+ chars>/);
  // and nothing that belongs to a customer
  for (const secret of ["ozola@example.lv", "berzins", "+371", "customers", "4210"]) {
    assert.ok(!drawn.includes(secret), `${secret} must not survive the filter`);
  }
  assert.ok(dropped >= 5, "and the filter says how much it removed, so 'it ran' is checkable");
});

test("a number is a value: 12 can be a row count or a salary, and the filter cannot tell", () => {
  const { shape } = shapeOf({ total: 12400, salary: 12 });
  const drawn = renderShape(shape);
  assert.match(drawn, /total: <number>/);
  assert.ok(!drawn.includes("12400"), "a count that is really a salary is the whole reason for this rule");
});

test("an array is described by its length and ONE shape, not by every row", () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({ email: `p${i}@example.lv` }));
  const { shape } = shapeOf(many);
  const drawn = renderShape(shape);
  assert.match(drawn, /^\[1000 × /);
  assert.ok(!drawn.includes("@example.lv"), "a thousand rows have one shape; describing each is the data again");
});

test("a real value gets through ONLY on a person's list", () => {
  const bare = renderShape(shapeOf({ site: "acme.atlassian.net" }).shape);
  assert.ok(!bare.includes("atlassian"), "nothing is exempt by looking harmless");

  const approved = shapeOf({ site: "acme.atlassian.net", who: "Ozola" }, { approved: ["acme.atlassian.net"] });
  const drawn = renderShape(approved.shape);
  assert.match(drawn, /"acme\.atlassian\.net"/, "a human-approved value is R7's own escape hatch");
  assert.ok(!drawn.includes("Ozola"), "and it is an allowlist, not a mood");
  assert.equal(approved.kept, 1);
  assert.equal(approved.dropped, 1);
});

test("redactState describes every earlier step, and counts what it kept out", () => {
  const r = redactState({ recon: RECON, plan: { steps: ["a", "b"] } });
  assert.equal(typeof r.state.recon, "string", "a prompt gets a description, not an object to re-serialize");
  assert.ok(!JSON.stringify(r.state).includes("ozola"));
  assert.ok(r.dropped > 0 && r.kept === 0);
});

test("the DECLARATION is what makes it happen: shape_only redacts before a prompt exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-recon-"));
  const clock = fixedClock();
  let sawPrompt = "";
  const medium: Medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model: {
      name: "remembers-what-it-was-told",
      call: async ({ prompt }) => {
        sawPrompt = prompt;
        return { text: "ok", costUsd: 0.01 };
      },
    },
  };
  const dir = join(root, "genome", "forge");
  mkdirSync(join(dir, "steps"), { recursive: true });
  writeFileSync(join(dir, "config.json"), "{}");
  writeFileSync(
    join(dir, "cell.toml"),
    `
name = "forge"
domain = "engineering"
workflow = "forge"
consumes = ["task.cell.build_requested"]
produces = []
concurrency = 1
queue_limit = 5
max_runs_per_hour = 5
needs = ["delivery", "journal", "budget", "clock", "model"]

[budget]
max_usd_per_run = 0.5

[[steps]]
name = "recon"
executor = "code"
module = "steps/recon.mjs"

[[steps]]
name = "draft"
executor = "ai"
shape_only = true
approved_values = ["customers"]
prompt = "Here is the territory:\\n{{state.recon}}\\nPlan a cell for it."
`,
  );
  writeFileSync(join(dir, "steps", "recon.mjs"), `export default async () => ({ output: ${JSON.stringify(RECON)} });\n`);

  const cell = await Cell.open({ cellRoot: dir, orgRoot: root, medium });
  const receipt = await cell.invoke({}, { idempotencyKey: "forge:1" });
  assert.equal(receipt.status, "ok", receipt.error ?? "(no error recorded)");

  // the model saw the shape and the one approved name, and no customer at all
  assert.match(sawPrompt, /email: <string, \d+ chars>/);
  assert.match(sawPrompt, /"customers"/);
  for (const secret of ["ozola@example.lv", "+371", "4210"]) assert.ok(!sawPrompt.includes(secret), `${secret} reached the model`);

  // and the journal can be audited afterwards: this is what "a test proves it ran" means
  const line = medium.journal.readRaw().find((e) => e.step === "draft")!;
  assert.equal(line.shapeOnly, true);
  assert.ok((line.valuesDropped as number) > 0);
  assert.equal(line.valuesKept, 1);

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the declaration is refused where it would mean nothing", () => {
  const bad = (block: string): string => {
    try {
      parseManifest(`
name = "x"
domain = "d"
workflow = "w"
consumes = ["t.a"]
produces = []
needs = ["journal"]

[[steps]]
name = "s"
${block}
`);
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  };
  // a code step has no prompt, so there is no boundary for the filter to sit at
  assert.match(bad('executor = "code"\nmodule = "steps/s.mjs"\nshape_only = true'), /has no prompt/);
  assert.match(bad('executor = "maintain"\naction = "delivery.prune"\nretention_days = 1\nshape_only = true'), /has no prompt/);
  // an allowlist without the filter is a list of things that were visible anyway
  assert.match(bad('executor = "ai"\nprompt = "p"\napproved_values = ["x"]'), /only means something under shape_only/);
});
