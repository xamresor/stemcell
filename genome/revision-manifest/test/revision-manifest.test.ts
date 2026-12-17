import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import type { ModelCall, ModelPort, ModelResult } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { redactText } from "../steps/redact.js";
import { parseRows } from "../steps/verify-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-09-10T10:00:00Z");

const TEXT = "A contact book for a consultant. I write a note by e-mail and it becomes a card. Once a week it tells me who went quiet. Nothing leaves my server.";

test("the manifest: a model between two code steps, one effect, one occasion", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.steps.map((s) => `${s.name}:${s.executor}`), ["brief:code", "atomise:ai", "verify:code"]);
  assert.deepEqual(m.effects, ["corpus.egress"]);
  assert.deepEqual(m.consumes, ["task.revision.submitted"]);
  assert.deepEqual(m.produces, ["task.revision.manifested"]);
});

test("redact: shapes of secrets vanish, the label stays, the sentence still reads", () => {
  const r = redactText("use token sk-abcdefghijklmnopqrstuvwxyz1234 and bot 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw12345 please; password: hunter2 ok");
  assert.ok(!r.text.includes("sk-abcdef"));
  assert.ok(!r.text.includes("hunter2"));
  assert.match(r.text, /password: \[REDACTED:PASSWORD\]/);
  assert.match(r.text, /\[REDACTED:TELEGRAM_BOT_TOKEN\]/);
  assert.deepEqual(r.redactions.map((x) => x.kind).sort(), ["OPENAI_KEY", "PASSWORD", "TELEGRAM_BOT_TOKEN"]);
  assert.deepEqual(redactText(TEXT).redactions, [], "plain prose is left alone");
});

test("parseRows: a quote must be IN the text, verbatim up to whitespace and quotes; duplicates and rows without a quote are dropped and named", () => {
  const good = JSON.stringify({ id: "R01", quote: "I write a note by e-mail and it becomes a card", requirement: "An e-mailed note creates a card.", implicit: false });
  const paraphrase = JSON.stringify({ id: "R02", quote: "notes sent by email turn into cards", requirement: "x", implicit: false });
  const implicit = JSON.stringify({ id: "R03", quote: "Nothing leaves my server", requirement: "The model runs where? (implied: on the owner's server)", implicit: true });
  const dup = JSON.stringify({ id: "R04", quote: "it becomes a card", requirement: "An e-mailed note creates a card.", implicit: false });
  const { rows, problems } = parseRows(["```json", good, paraphrase, implicit, dup, "```"].join("\n"), TEXT);
  assert.deepEqual(rows.map((r) => r.id), ["R01", "R02i"]);
  assert.equal(rows[1]!.status, "question", "an implicit requirement is a question, not a fact");
  assert.ok(problems.some((p) => p.includes("not in the text")));
  assert.ok(problems.some((p) => p.includes("duplicate")));
});

const REGISTRY = new StaticRegistry([
  { name: "revision-manifest", domain: "revision", workflow: "revision-manifest", consumes: ["task.revision.submitted"], produces: ["task.revision.manifested"], cell_contract_version: 1 },
  { name: "revision-audit", domain: "revision", workflow: "revision-audit", consumes: ["task.revision.manifested"], produces: [], cell_contract_version: 1 },
]);
class ScriptedModel implements ModelPort {
  name = "scripted"; calls: ModelCall[] = [];
  constructor(private readonly answer: string) {}
  async call(c: ModelCall): Promise<ModelResult> { this.calls.push(c); return { text: this.answer, costUsd: 0.01 }; }
}
async function open(model: ModelPort) {
  const root = mkdtempSync(join(tmpdir(), "sc3-revman-"));
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], budget_usd_per_day: 5 }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock, model };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  return { cell, root, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}
const payloadOf = (c: { body: string } | undefined) => (c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {});

test("through layer 2: text → version 1 on disk (redacted) → rows with quotes → manifested for the audit; a second text is version 2", async () => {
  const answer = [
    JSON.stringify({ id: "R01", quote: "I write a note by e-mail and it becomes a card", requirement: "An e-mailed note creates a card.", implicit: false }),
    JSON.stringify({ id: "R02", quote: "Once a week it tells me who went quiet", requirement: "A weekly message lists contacts gone quiet.", implicit: false }),
    JSON.stringify({ id: "R03", quote: "Nothing leaves my server", requirement: "No data leaves the owner's server.", implicit: false }),
  ].join("\n");
  const model = new ScriptedModel(answer);
  const f = await open(model);
  const r = await f.cell.invoke({ text: `${TEXT} My mail password: hunter2.`, by: "owner", source: "page:1" }, { type: "task.revision.submitted", idempotencyKey: "rev:1" });
  assert.equal(r.status, "ok", r.error ?? "");
  const v1 = readFileSync(join(f.root, "out", "cells", "revision-manifest", "revisions", "1.md"), "utf8");
  assert.ok(!v1.includes("hunter2"), "the secret never reached the disk");
  assert.ok(!model.calls[0]!.prompt.includes("hunter2"), "nor the model");
  assert.ok(existsSync(join(f.root, "out", "cells", "revision-manifest", "manifests", "1.md")));
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered), ["revision-audit"]);
  const p = payloadOf(f.medium.delivery.claimNext("revision-audit"));
  assert.equal(p["version"], 1);
  assert.equal((p["rows"] as unknown[]).length, 3);

  const r2 = await f.cell.invoke({ text: `${TEXT} And a board.`, by: "owner", source: "page:2" }, { type: "task.revision.submitted", idempotencyKey: "rev:2" });
  assert.equal(r2.status, "ok", r2.error ?? "");
  assert.ok(existsSync(join(f.root, "out", "cells", "revision-manifest", "revisions", "2.md")), "appended, never merged");
  assert.match(readFileSync(join(f.root, "out", "cells", "revision-manifest", "revisions", "current.md"), "utf8"), /And a board/);
  f.cleanup();
});

test("a model that paraphrased everything yields no rows, writes no manifest for the audit, and asks a person", async () => {
  const f = await open(new ScriptedModel(JSON.stringify({ id: "R01", quote: "notes become cards somehow", requirement: "x", implicit: false })));
  const r = await f.cell.invoke({ text: TEXT, by: "owner" }, { type: "task.revision.submitted", idempotencyKey: "rev:3" });
  assert.equal(r.status, "needs_human");
  assert.match(r.error ?? "", /not in the text/);
  assert.deepEqual(r.emitted, []);
  f.cleanup();
});
