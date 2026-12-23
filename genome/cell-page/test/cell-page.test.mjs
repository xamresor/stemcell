// cell-page: one cell on one page. What is worth asserting: the anatomy comes from the REAL manifest, the
// prompt of a model step is on the page, a secret in the deployment's config is not, and a run record on disk
// is listed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, writeRunRecord } from "@stem-cell/cell";
import { renderCell } from "../steps/draw.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const NOW = Date.parse("2026-09-10T08:00:00.000Z");

const entry = (name, extra = {}) => ({ name, domain: "d", workflow: "w", consumes: [], produces: [], cell_contract_version: 1, ...extra });
const REGISTRY = new StaticRegistry([
  entry("cell-page"),
  entry("contact-intake", { domain: "crm", consumes: ["task.crm.record_requested"], produces: ["task.crm.recorded"], cell_version: "0.1.0" }),
]);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-cellpage-"));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }), clock };
  // a deployment config for the cell being looked at — with a key that looks like a secret, to prove it never reaches the page
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "contact-intake.json"), JSON.stringify({ dataDir: "/srv/book", stages: ["Enquiry", "Delivered"], api_key: "sk-THIS-MUST-NOT-SHOW" }));
  mkdirSync(join(root, "out", "config", "corrections"), { recursive: true });
  writeFileSync(join(root, "out", "config", "corrections", "contact-intake.md"), "- A name in <b>capitals</b> is a company.\n");
  // one run record, written by the one writer
  writeRunRecord(join(root, "runs", "contact-intake"), { cell: "contact-intake", task: "crm-record:tg:900", workflow: "contact-intake", outcome: "ok", costUsd: 0.004, durationMs: 1234, body: "# contact-intake\n\nsteps: brief(code/ok) → interpret(ai/ok) → record(code/ok)\n\nevidence:\n- /srv/book/person/p_anna.json\n" }, "note:900", NOW - 60_000);
  medium.journal.append({ runId: "r1", cell: "contact-intake", step: "interpret", executor: "ai", ms: 900, outputHash: "", status: "ok", costUsd: 0.004 });
  return {
    root, medium,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("the manifest: a storefront with no tab, no effects, nothing to spend", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, []);
  assert.deepEqual(m.effects, []);
  assert.equal(m.ui, undefined, "a page that needs ?cell= is a destination, not a tab");
  assert.equal(m.steps.map((s) => s.executor).join(","), "observe,code");
  assert.ok(!m.needs.includes("model"));
});

test("the page shows what the cell is made of — steps, prompt, files — and what it did, with secrets redacted", async () => {
  const f = fixture();
  const receipt = await (await f.open()).render({ query: { cell: "contact-intake" } }, "look:contact-intake");
  assert.equal(receipt.status, "ok", receipt.error ?? "");
  const html = readFileSync(join(f.root, "out", "cells", "cell-page", "cell.html"), "utf8");
  assert.match(html, /что сказал владелец.*A name in &lt;b&gt;capitals&lt;\/b&gt; is a company/s, "the owner's corrections, as text");
  // anatomy from the real manifest
  assert.match(html, /brief<\/b>/);
  assert.match(html, /interpret<\/b>/);
  assert.match(html, /ex-ai/, "the model step is marked as the model's");
  assert.match(html, /You turn ONE note from the owner/, "the agent's prompt is on the page");
  assert.match(html, /<code>cards\.ts<\/code>/, "the scripts under steps/ are listed");
  assert.match(html, /corpus\.egress/);
  // config: the deployment's word is shown, the secret is not
  assert.match(html, /\/srv\/book/);
  assert.ok(!html.includes("sk-THIS-MUST-NOT-SHOW"), "a value under a secret-looking key never reaches the page");
  assert.match(html, /•••/);
  // the run record and the journal
  assert.match(html, /crm-record:tg:900/);
  assert.match(html, /brief\(code\/ok\) → interpret\(ai\/ok\)/);
  assert.match(html, /\$0\.004/);
  f.cleanup();
});

test("the last trial of other models is on the page: who agreed, for how much, and no word of the letters", async () => {
  const f = fixture();
  const trial = {
    at: new Date(NOW - 3_600_000).toISOString(), cell: "contact-intake", step: "interpret", reference: "opus", spend: { costUsd: 0.1 },
    models: [{ name: "opus", self: true, agreed: 5, compared: 5, failed: 0, usdEach: 0.011, ms: 2700 }, { name: "haiku", agreed: 3, compared: 5, failed: 0, usdEach: 0.0021, ms: 1900 }],
    cases: [{ at: "", runId: "a", answers: { haiku: { said: "differed", text: "SOMEBODY'S LETTER", ms: 1 } } }],
  };
  mkdirSync(join(f.root, "out", "cells", "contact-intake", "measured"), { recursive: true });
  writeFileSync(join(f.root, "out", "cells", "contact-intake", "measured", "interpret.json"), JSON.stringify(trial));
  await (await f.open()).render({ query: { cell: "contact-intake" } }, "look:measured");
  const html = readFileSync(join(f.root, "out", "cells", "cell-page", "cell.html"), "utf8");
  assert.match(html, /замер на разных моделях.*haiku<\/b><\/td><td>3 из 5<\/td><td>\$0\.002/s);
  assert.match(html, /opus.*с ней сравнивали/s);
  assert.doesNotMatch(html, /SOMEBODY'S LETTER/);
  f.cleanup();
});

test("a step says who answers it: the model, or code that was written out of its answers", () => {
  const page = (learning) =>
    renderCell({ name: "x", found: true, recent: [], stability: [], waiting: [], runs: [], anatomy: { domain: "d", workflow: "w", enabled: true, consumes: [], produces: [], effects: [], needs: [], files: [], config: {}, layers: {}, steps: [{ name: "judge", executor: "ai", prompt: "p" }] }, learning: [{ step: "judge", runs: 9, usd: 0, examples: 50, goal: { goal: 95, sample: 50, every: 20, tries: 5 }, checked: { judged: 33, matched: 31 }, ...learning }] }, NOW);
  assert.match(page({ state: "on", version: 2, now: 0.5 }), /отвечает код версии 2: верно 31 из 33, цель 95% из 50; в последних прогонах он дал 50% ответов; где он не уверен, спрашивают модель/);
  assert.match(page({ state: "trying", version: 1 }), /отвечает модель, код версии 1 идёт рядом: верно 31 из 33, цель 95% из 50</);
  assert.match(page({ state: "trying", version: 1, checked: { judged: 0, matched: 0 } }), /идёт рядом: сравнений ещё нет, цель 95% из 50</);
  assert.match(page({ state: "on", version: 1, back: "goal", now: 0.3 }), /снова отвечает модель, код версии 1 доказывает себя заново \(владелец поднял цель\): верно 31 из 33/);
  assert.match(page({ state: "off", version: 1 }), /код здесь не отвечает: так решил владелец/);
  assert.match(page({ version: 0, now: 0.8 }), /черновик кода идёт рядом: верно 31 из 33, цель 95% из 50; в последних прогонах он дал 80%/);
  assert.doesNotMatch(page({ version: 0 }), /отвечает/, "there is no code, so there is nothing to say");
  assert.match(page({ state: "trying", version: 1, checked: { judged: 33, matched: 31, exam: 12 } }), /верно 31 из 33, с экзамена из них 12, цель 95% из 50/);
});

test("a step that was given up is marked, with how much of it code can really give", () => {
  const page = (learning) =>
    renderCell({ name: "x", found: true, recent: [], stability: [], waiting: [], runs: [], anatomy: { domain: "d", workflow: "w", enabled: true, consumes: [], produces: [], effects: [], needs: [], files: [], config: {}, layers: {}, steps: [{ name: "judge", executor: "ai", prompt: "p" }] }, learning: [{ step: "judge", runs: 9, usd: 0, examples: 50, goal: { goal: 95, sample: 50, every: 20, tries: 5 }, checked: { judged: 33, matched: 31 }, ...learning }] }, NOW);
  assert.match(page({ state: "trying", version: 3, now: 0.37, misses: 5, givenUp: true }), /дальше код не идёт: попыток подряд без пользы 5, он даёт 37% ответов модели/);
  assert.match(page({ state: "on", version: 3, now: 0.37, misses: 6, givenUp: true }), /отвечает код версии 3.*дальше код не идёт: попыток подряд без пользы 6/s);
  assert.match(page({ state: "trying", version: 0, misses: 5, givenUp: true }), /кодом этот шаг не становится: попыток подряд без пользы 5/);
  assert.doesNotMatch(page({ state: "trying", version: 3, now: 0.37, misses: 4 }), /не идёт|не становится/);
  assert.doesNotMatch(page({ state: "off", version: 3, now: 0.37, misses: 5, givenUp: true }), /не идёт/, "the owner has said no, and that is the end of it");
});

test("no cell asked for, and a cell that does not exist, are said in words rather than drawn empty", async () => {
  const f = fixture();
  const cell = await f.open();
  const none = await cell.render({ query: {} }, "look:none");
  assert.equal(none.status, "ok", none.error ?? "");
  assert.match(readFileSync(join(f.root, "out", "cells", "cell-page", "cell.html"), "utf8"), /какая клетка\?/);
  const ghost = await cell.render({ query: { cell: "no-such-cell" } }, "look:ghost");
  assert.equal(ghost.status, "ok", ghost.error ?? "");
  assert.match(readFileSync(join(f.root, "out", "cells", "cell-page", "cell.html"), "utf8"), /такой клетки нет/);
  f.cleanup();
});

test("renderCell is pure: a view with no anatomy still draws its events", () => {
  const html = renderCell({ name: "x", found: true, recent: [{ ts: new Date(NOW).toISOString(), step: "s", executor: "code", status: "ok", ms: 3 }], stability: [], waiting: [], runs: [] }, NOW);
  assert.match(html, /манифест недоступен/);
  assert.match(html, /<code>s<\/code>/);
});

test("a run says what it took in words, and a cap is the cap of one run", () => {
  const anatomy = { domain: "d", workflow: "w", consumes: [], produces: [], effects: [], needs: [], files: [], config: {}, layers: {}, corrections: [], steps: [], budget: { maxUsdPerRun: 0.3 } };
  const run = { run: "r", task: "t", outcome: "ok", ts: new Date(NOW).toISOString(), evidence: 0, mistakes: [], file: "r.md", countedUsd: 0.3, price: "price unknown, $0.30 counted" };
  const html = renderCell({ name: "c", found: true, recent: [], stability: [], waiting: [], runs: [run], anatomy }, NOW);
  assert.match(html, /<td[^>]*>price unknown, \$0\.30 counted<\/td>/);
  assert.match(html, /до \$0\.30\d* за прогон/);
  assert.ok(!html.includes("undefined") && !html.includes("NaN"));
});

test("a long prompt opens with its first `promptChars` and folds the whole of it; a short one is just shown", () => {
  const anatomy = { domain: "d", workflow: "w", consumes: [], produces: [], effects: [], needs: [], files: [], config: {}, layers: [] };
  const page = (prompt) => renderCell({ name: "c", found: true, recent: [], stability: [], waiting: [], runs: [], anatomy: { ...anatomy, steps: [{ name: "think", executor: "ai", prompt }] } }, NOW, { promptChars: 10 });
  const long = page("abcdefghijKLMNOP");
  assert.match(long, /<pre>abcdefghij…<\/pre><details class="prompt">/);
  assert.match(long, /<pre>abcdefghijKLMNOP<\/pre>/, "nothing is hidden for good");
  assert.ok(!page("short").includes('class="prompt"'));
});
