// The verifier, argued with directly, and the whole cell through layer 2 against a model that answers
// from a script — so every way an answer can be wrong is a test rather than a hope.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { parseVerdicts } from "../steps/verdicts.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-08-18T10:00:00Z");

const REGISTRY = new StaticRegistry([
  { name: "lead-triage", domain: "leads", workflow: "lead-triage", consumes: ["task.leads.collected"], produces: ["task.leads.judged", "task.human.decision_requested"], cell_contract_version: 1 },
  { name: "lead-letter", domain: "leads", workflow: "lead-letter", consumes: ["task.leads.judged"], produces: ["task.human.decision_requested"], cell_contract_version: 1 },
  { name: "human-inbox", domain: "escalation", workflow: "human-inbox", consumes: ["task.human.decision_requested"], produces: [], cell_contract_version: 1 },
]);

class ScriptedModel implements ModelPort {
  name = "scripted";
  calls: ModelCall[] = [];
  constructor(private readonly answer: string, private readonly cost = 0.03) {}
  async call(c: ModelCall): Promise<ModelResult> {
    this.calls.push(c);
    return { text: this.answer, costUsd: this.cost };
  }
}

const listing = (id: string, title: string, body: string) => ({
  id, source: "ss.lv", feed: "programmer", url: `https://www.ss.lv/msg/lv/work/are-required/programmer/${id}.html`,
  title, body, fullText: body, company: "SIA Test", schedule: "", bodyKind: "text", publishedIso: "2026-08-18T08:00:00.000Z",
});

test("the manifest declares the one effect it has and a cap above the measured floor", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, ["corpus.egress"], "fragments of an advert leave the machine: declared, not assumed");
  assert.ok(m.needs.includes("model") && m.needs.includes("budget"));
  assert.ok((m.budget?.max_usd_per_run ?? 0) >= 0.05, "a cap below the ~$0.03 call floor is a step that can never run");
  assert.ok(m.max_runs_per_hour && m.max_runs_per_hour > 0, "invariant 9: an ai step needs a throttle");
});

test("a verdict about a listing nobody sent is refused", () => {
  const { verdicts, problems } = parseVerdicts(
    ['{"id":"aaa","fit":"keep","why":"backend php","pay":"unknown","role":"php dev"}',
     '{"id":"ghost","fit":"keep","why":"invented","pay":"€60/h","role":"dream job"}'].join("\n"),
    ["aaa"],
  );
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]!.id, "aaa");
  assert.ok(problems.some((p) => p.includes("never sent")), problems.join("; "));
});

test("every listing sent must come back, and a silent omission is a problem", () => {
  const { problems } = parseVerdicts('{"id":"aaa","fit":"drop","why":"sales role","pay":"unknown","role":"sales"}', ["aaa", "bbb"]);
  assert.ok(problems.some((p) => p.includes("no verdict came back for bbb")), problems.join("; "));
});

test("neither-keep-nor-drop, a missing reason and prose are all refused", () => {
  const { verdicts, problems } = parseVerdicts(
    ['I looked at these and here is what I think:',
     '{"id":"aaa","fit":"maybe","why":"not sure","pay":"unknown","role":"x"}',
     '{"id":"bbb","fit":"keep","why":"","pay":"unknown","role":"x"}'].join("\n"),
    ["aaa", "bbb"],
  );
  assert.deepEqual(verdicts, []);
  assert.equal(problems.filter((p) => p.includes("neither keep nor drop")).length, 1);
  assert.equal(problems.filter((p) => p.includes("without a reason")).length, 1);
  assert.ok(problems.some((p) => p.includes("not a verdict")));
});

test("a fenced answer still parses — the fence is noise, not a failure", () => {
  const { verdicts } = parseVerdicts('```json\n{"id":"aaa","fit":"keep","why":"laravel api work","pay":"€55/h","role":"backend"}\n```', ["aaa"]);
  assert.equal(verdicts.length, 1);
  assert.equal(verdicts[0]!.pay, "€55/h");
});

async function run(root: string, model: ModelPort, payload: unknown) {
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "lead-triage.json"), JSON.stringify({ maxListingsPerRun: 12, floorEurPerHour: 50 }));
  mkdirSync(join(root, "out", "config"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke(payload as Record<string, unknown>, { idempotencyKey: `judge:${Math.random()}` });
  return { receipt, medium };
}

test("a good answer becomes keep and drop lists, and the kept ones carry their url", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-"));
  const model = new ScriptedModel(
    ['{"id":"aaa","fit":"keep","why":"laravel backend, remote","pay":"unknown","role":"php backend"}',
     '{"id":"bbb","fit":"drop","why":"on-site sales, wrong profession","pay":"€800/mo","role":"sales"}'].join("\n"),
  );
  const { receipt, medium } = await run(root, model, {
    source: "ss.lv",
    readAtIso: "2026-08-18T09:59:00.000Z",
    fresh: [listing("aaa", "Laravel izstrādātājs", "Meklējam PHP/Laravel izstrādātāju API darbam, attālināti."),
            listing("bbb", "Pārdošanas vadītājs", "Klientu piesaiste, birojs Rīgā, pilna slodze.")],
  });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(model.calls.length, 1, "one call per run — twenty listings must not cost twenty calls");
  assert.ok(model.calls[0]!.prompt.includes("id=aaa") && model.calls[0]!.prompt.includes("id=bbb"));
  assert.ok(model.calls[0]!.prompt.includes("50"), "the floor came from the DEPLOYMENT's config — the cartridge ships 0, meaning nobody has said");
  assert.ok(receipt.costUsd > 0, "the ledger captured what the call actually cost");

  const claimed = medium.delivery.claimNext("lead-letter");
  const out = JSON.parse(claimed!.body).metadata["stemcell.payload"];
  assert.equal(out.counts.keep, 1);
  assert.equal(out.counts.drop, 1);
  assert.equal(out.keep[0].id, "aaa");
  assert.match(out.keep[0].url, /ss\.lv/);
  assert.ok(out.keep[0].text.length > 10, "the kept listing carries its text so the letter step needs no second fetch");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("half an answer is not a triage result — it asks for a person", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-half-"));
  const model = new ScriptedModel('{"id":"aaa","fit":"keep","why":"fits","pay":"unknown","role":"backend"}');
  const { receipt, medium } = await run(root, model, {
    source: "ss.lv",
    fresh: [listing("aaa", "A", "text a"), listing("bbb", "B", "text b"), listing("ccc", "C", "text c"), listing("ddd", "D", "text d")],
  });
  assert.equal(receipt.status, "needs_human", receipt.error ?? "");
  assert.match(String(receipt.error), /1 usable verdicts out of 4/);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("keeping nothing is a decision: the letter cell is not woken at all", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-empty-"));
  const model = new ScriptedModel("(should not be called)");
  const { receipt, medium } = await run(root, model, { source: "ss.lv", fresh: [] });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.equal(receipt.emitted.length, 0, "nothing kept, so nothing is announced — and no model is paid downstream");
  assert.equal(medium.delivery.claimNext("lead-letter"), undefined);
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a cartridge with no floor stated does not invent one", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-nofloor-"));
  const model = new ScriptedModel('{"id":"aaa","fit":"keep","why":"backend work","pay":"unknown","role":"backend"}');
  // no lead-triage.json at all: the shipped default is 0, which the prompt reads as "no bar was set"
  mkdirSync(join(root, "out", "config"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({ source: "x", fresh: [listing("aaa", "Backend", "PHP work")] }, { idempotencyKey: "judge:nofloor" });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.ok(model.calls[0]!.prompt.includes("floor of 0 EUR/hour applies only when it is above zero"), "the prompt says a zero floor means nobody set one");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a batch bigger than the cap is said out loud, and the part that was judged still travels", async () => {
  // The loss this replaces: the first live run took 21 listings, judged 8 and put 13 on the floor
  // (2026-08-19). The first fix tried to re-announce the remainder to this same cell; layer 2 refused,
  // correctly — a cell never feeds itself, or a loop is born. The second fix ended the run in needs_human,
  // and such a run announces nothing: the judged part was paid for and never left. So both are checked
  // where they land, on the wire: the judgement, and a question naming what was left.
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-cap-"));
  const model = new ScriptedModel(
    ["aaa", "bbb"].map((id) => JSON.stringify({ id, fit: "keep", why: "backend work", pay: "unknown", role: "x" })).join("\n"),
  );
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "lead-triage.json"), JSON.stringify({ maxListingsPerRun: 2 }));
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke(
    { source: "ss.lv", fresh: ["aaa", "bbb", "ccc", "ddd", "eee"].map((id) => listing(id, `T ${id}`, `text ${id}`)) },
    { idempotencyKey: "judge:cap" },
  );

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const payload = (to: string) => JSON.parse(medium.delivery.claimNext(to)!.body).metadata["stemcell.payload"];
  assert.deepEqual(payload("lead-letter").keep.map((k: { id: string }) => k.id), ["aaa", "bbb"]);
  const asked = payload("human-inbox");
  assert.match(asked.title, /3 listing\(s\) did not fit/);
  for (const id of ["ccc", "ddd", "eee"]) assert.ok(asked.detail.includes(`T ${id}`), `${id} is named, not only counted`);
  assert.ok(asked.options.length >= 2, "human-inbox refuses a question with one option");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a listing this machine already answered by hand never reaches the model", async () => {
  // The organism cannot know what a person did outside it. `jmfok` was a fresh lead to the cell and an
  // application sent two weeks earlier in the real world (2026-08-19) — one more scan and a second letter
  // would have gone to the same company.
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-answered-"));
  const model = new ScriptedModel(JSON.stringify({ id: "bbb", fit: "keep", why: "fits", pay: "unknown", role: "backend" }));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "lead-triage.json"), JSON.stringify({ alreadyAnswered: ["aaa"] }));
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
    model,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  const receipt = await cell.invoke({ source: "ss.lv", fresh: [listing("aaa", "A", "text a"), listing("bbb", "B", "text b")] }, { idempotencyKey: "judge:answered" });

  assert.equal(receipt.status, "ok", receipt.error ?? "");
  assert.ok(!model.calls[0]!.prompt.includes("id=aaa"), "the answered listing was never shown to the model");
  assert.ok(model.calls[0]!.prompt.includes("id=bbb"));
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("the judge runs in the shadow: the model's verdict travels, and the journal says whether the rules agreed", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-triage-"));
  const model = new ScriptedModel(
    ['{"id":"aaa","fit":"keep","why":"laravel backend, remote","pay":"unknown","role":"php backend"}',
     '{"id":"bbb","fit":"drop","why":"on-site sales, wrong profession","pay":"€800/mo","role":"sales"}'].join("\n"),
  );
  const { receipt, medium } = await run(root, model, {
    source: "ss.lv",
    fresh: [listing("aaa", "Laravel izstrādātājs", "Meklējam PHP/Laravel izstrādātāju API darbam, attālināti."),
            listing("bbb", "Pārdošanas vadītājs", "Klientu piesaiste, birojs Rīgā, pilna slodze.")],
  });
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const judge = medium.journal.read({ cell: "lead-triage", step: "judge" }).at(-1)!;
  assert.equal(judge.executor, "shadow");
  assert.equal(judge.shadowMatched, true, "the rules reached the same two decisions in their own words");
  rmSync(root, { recursive: true, force: true });
});
