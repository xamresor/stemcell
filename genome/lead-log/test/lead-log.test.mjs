// The ledger makes three claims worth testing: verdicts and letters come from the ENGINE's step records
// (not from any cell's own files), decisions come from the WIRE and are remembered, and a listing with a
// letter but no decision is shown as waiting rather than invented as decided.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { ledger, renderLeads } from "../steps/draw.mjs";
import { listingOf } from "../steps/remember.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const entry = (name, extra = {}) => ({ name, domain: "d", workflow: "w", consumes: [], produces: [], cell_contract_version: 1, ...extra });
const REGISTRY = new StaticRegistry([entry("lead-log", { consumes: ["task.human.decided"] }), entry("human-inbox", { produces: ["task.human.decided"] })]);

/** What the engine writes for `record = "output"` — the same shape steps.ts writes, by hand here. */
function record(root, cell, step, runId, at, output) {
  const dir = join(root, "out", "cells", cell, "records", step);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}.json`), JSON.stringify({ runId, cell, step, at, output }, null, 2));
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-leadlog-"));
  const clock = fixedClock(Date.parse("2026-09-09T09:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
  };
  // two triage runs: the second re-judges "b" and adds "c"
  record(root, "lead-triage", "verify", "T1", "2026-09-08T14:00:00.000Z", {
    sent: [
      { id: "a", title: "Laravel API for a shop", url: "https://ss.lv/a", source: "ss.lv" },
      { id: "b", title: "Frontend only", url: "https://ss.lv/b", source: "ss.lv" },
    ],
    keep: [{ id: "a", fit: "keep", why: "backend, remote", pay: "unknown", role: "backend", url: "https://ss.lv/a", title: "Laravel API for a shop", source: "ss.lv", text: "…" }],
    drop: [{ id: "b", fit: "drop", why: "frontend role", pay: "unknown", role: "frontend" }],
    counts: { sent: 2, keep: 1, drop: 1, problems: 0, deferred: 0 },
    problems: [],
    readAtIso: "2026-09-08T14:00:00.000Z",
  });
  record(root, "lead-triage", "verify", "T2", "2026-09-09T08:00:00.000Z", {
    sent: [
      { id: "b", title: "Frontend only (now with PHP)", url: "https://ss.lv/b", source: "ss.lv" },
      { id: "c", title: "Data export job", url: "https://ss.lv/c", source: "ss.lv" },
    ],
    keep: [{ id: "b", fit: "keep", why: "now asks for PHP too", pay: "40 €/h", role: "fullstack", url: "https://ss.lv/b", title: "Frontend only (now with PHP)", source: "ss.lv", text: "…" }],
    drop: [{ id: "c", fit: "drop", why: "one-off, below floor", pay: "10 €/h", role: "data entry" }],
    counts: { sent: 2, keep: 1, drop: 1, problems: 0, deferred: 0 },
    problems: [],
    readAtIso: "2026-09-09T08:00:00.000Z",
  });
  record(root, "lead-letter", "verify", "L1", "2026-09-08T14:05:00.000Z", {
    drafted: [{ id: "a", subject: "Par Laravel API", url: "https://ss.lv/a", title: "Laravel API for a shop", file: "/x/a.md", letter: "Labdien, varu izveidot API…" }],
    rejected: [{ id: "b", problems: ["names a technology not in the facts: Shopify"] }],
    counts: { asked: 2, drafted: 1, rejected: 1, deferred: 0 },
  });
  return {
    root,
    medium,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("the manifest: two inlets, read-only, spends nothing", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.consumes, ["task.human.decided"], "decisions arrive on the wire, not from a file");
  assert.deepEqual(m.produces, []);
  assert.deepEqual(m.effects, []);
  assert.ok(!m.needs.includes("model"));
  assert.equal(m.steps.map((s) => s.executor).join(","), "code,observe,code");
  assert.equal(m.steps[1].view, "leads");
});

test("a render lists every judged listing newest first, latest verdict wins, letters attached", async () => {
  const f = fixture();
  const receipt = await (await f.open()).render({}, "view:1");
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const state = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("state.json")), "utf8"));
  assert.deepEqual(state.listings.map((l) => l.id), ["b", "c", "a"]);
  const b = state.listings.find((l) => l.id === "b");
  assert.equal(b.fit, "keep", "re-judged: the later record wins");
  assert.equal(b.title, "Frontend only (now with PHP)");
  assert.deepEqual(b.rejected, ["names a technology not in the facts: Shopify"]);
  const a = state.listings.find((l) => l.id === "a");
  assert.equal(a.letter.subject, "Par Laravel API");
  assert.match(a.letter.text, /Labdien/);
  const c = state.listings.find((l) => l.id === "c");
  assert.equal(c.fit, "drop");
  assert.equal(c.title, "Data export job", "a dropped listing is still named, from `sent`");
  assert.deepEqual(state.counts, { judged: 3, keep: 2, drop: 1, drafted: 1, rejected: 1 });

  const html = readFileSync(receipt.evidence.find((p) => p.endsWith(".html")), "utf8");
  assert.match(html, /3 объявлений/);
  assert.match(html, /ждёт решения/, "a letter with no decision is waiting, not decided");
  assert.match(html, /черновик отклонён/);
  f.cleanup();
});

test("a decision off the wire is remembered and shown beside its listing", async () => {
  const f = fixture();
  const cell = await f.open();
  const r1 = await cell.invoke(
    { id: "letter-a", chose: "send", decidedBy: "Romans", decidedAt: "2026-09-09T08:30:00.000Z", title: "Отклик на «Laravel API»" },
    { type: "task.human.decided", idempotencyKey: "decided:letter-a" },
  );
  assert.equal(r1.status, "ok", r1.error ?? "");
  const receipt = await cell.render({}, "view:2");
  const state = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("state.json")), "utf8"));
  assert.equal(state.decisions["letter-a"].chose, "send");
  const html = readFileSync(receipt.evidence.find((p) => p.endsWith(".html")), "utf8");
  assert.match(html, /send<\/span> <span class="muted">· Romans<\/span>/);
  assert.ok(!/ждёт решения/.test(html), "nothing else had a letter, so nothing else waits");
  f.cleanup();
});

test("?fit=keep narrows the rows but never the counts", () => {
  const view = {
    listings: [
      { id: "a", fit: "keep", judgedAt: "2026-09-09T08:00:00.000Z", title: "A" },
      { id: "b", fit: "drop", judgedAt: "2026-09-09T07:00:00.000Z", title: "B" },
    ],
    counts: { judged: 2, keep: 1, drop: 1, drafted: 0, rejected: 0 },
  };
  const html = renderLeads(view, {}, { fit: "keep" });
  assert.match(html, /2 объявлений/);
  assert.ok(html.includes(">A<"));
  assert.ok(!html.includes(">B<"));
});

test("a title from a listing is text on the page, never markup", () => {
  const view = { listings: [{ id: "x", fit: "keep", judgedAt: "2026-09-09T08:00:00.000Z", title: "<img src=x onerror=alert(1)>" }], counts: { judged: 1, keep: 1, drop: 0, drafted: 0, rejected: 0 } };
  const html = renderLeads(view, {});
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /&lt;img/);
});

test("only the rails' decisions map to a listing", () => {
  assert.equal(listingOf("letter-kbimg"), "kbimg");
  assert.equal(listingOf("wiring-nurse-7"), undefined);
  const rows = ledger({ listings: [{ id: "kbimg", fit: "keep", judgedAt: "t" }] }, { "letter-kbimg": { id: "letter-kbimg", chose: "drop" }, "other": { id: "other", chose: "x" } });
  assert.equal(rows[0].decision.chose, "drop");
});
