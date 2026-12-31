// The console. What is worth testing is not the markup but the two claims the page makes: the numbers
// come from the journal and the ports, and the nav is a projection of the manifests.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { renderDashboard, tabs } from "../steps/draw.mjs";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");

const entry = (name, extra = {}) => ({ name, domain: "d", workflow: "w", consumes: [], produces: [], cell_contract_version: 1, ...extra });

/** A week without anything, as the engine counts it. */
const week = (more = {}) => ({ workers: [], deeds: [], spend: { costUsd: 0 }, asked: 0, saved: [], trouble: [], ...more });
const draw = (view, more, o = {}) => renderDashboard(view, week(more), { nowMs: Date.parse("2026-08-01T06:00:00.000Z"), ...o });

const REGISTRY = new StaticRegistry([
  entry("dashboard", { consumes: [], ui: { tab: "Обзор", group: "core", icon: "🧬", order: 1 } }),
  entry("human-inbox", { ui: { tab: "Входящие", group: "core", icon: "✋", order: 2 } }),
  entry("spool-janitor", { max_runs_per_hour: 5 }),
]);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sc3-dash-"));
  const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 5, clock }),
    clock,
  };
  return {
    root,
    clock,
    medium,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

test("the manifest is read-only and its tab agrees with its socket", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.produces, [], "a page that could change the world is a page nobody dares reload");
  assert.deepEqual(m.effects, []);
  assert.equal(m.serve.port, undefined, "the door owns the port, not the cartridge");
  assert.equal(m.steps.map((s) => s.executor).join(","), "observe,observe,code");
  assert.ok(!m.needs.includes("model"), "nothing here can spend");
});

test("money taken for a call whose price nobody knows is named as such, and the day's limit is there", () => {
  const totals = { cells: 0, backlog: 0, dead: 0, waitingForAPerson: 0, disabled: 0, spentUsd: 1, limitUsd: 5 };
  const page = (more) => draw({ cells: [], totals: { ...totals, ...more } });
  assert.match(page({ assumedUsd: 1.5, dayLimitUsd: 2 }), /\$1\.00<.*of \$5\.00 · \$1\.50 more is taken: price unknown · up to \$2\.00 a day<.*width:50%/s);
  assert.match(page({}), /of \$5\.00<div class="bar"><i style="width:20%/, "and nothing is said that is not so");
});

test("whoever only looks sees what came of it, in the owner's language, and what stands", () => {
  const done = {
    workers: [{ cell: "lead-triage", gave: 14 }, { cell: "looker", gave: 0 }, { cell: "digest", gave: 20 }],
    deeds: [{ what: "a letter", times: 3, allowed: 1 }, { what: "<b>odd</b>", times: 1, allowed: 0 }],
    spend: { costUsd: 1.2 },
    asked: 60,
    saved: [{ cell: "lead-triage", step: "judge", answers: 35 }],
    trouble: [
      { cell: "job-board", step: "fetch", status: "failed", note: "a password that is wrong", times: 654, since: "2026-07-25T13:01:00Z" },
      { cell: "mail", step: "send", status: "failed", times: 5, since: "2026-07-20T13:01:00Z", until: "2026-07-28T13:01:00Z" },
    ],
  };
  const view = { cells: [], totals: { cells: 0, backlog: 0, dead: 0, waitingForAPerson: 0, disabled: 0, spentUsd: 1, limitUsd: 5 } };
  const page = draw(view, done, { timezone: "Europe/Riga" });
  assert.match(page, /Done in seven days.*<li>outside this machine: a letter 3, &lt;b&gt;odd&lt;\/b&gt; 1<\/li><li>results: digest 20, lead-triage 14<\/li><li>questions to models: 60, \$1\.20<\/li><li>answered by code instead of a model: 35<\/li>/s);
  assert.match(page, /cell=job-board.*stands since 25 July, tried 654 times/);
  assert.ok(!page.includes("a password that is wrong"), "why it stands is on that worker's own page, which a visitor may not have");
  assert.ok(!page.includes("cell=mail"), "what works again is no news here");
  assert.match(draw(view, done, { language: "ru" }), /<html lang="ru">.*результаты: digest 20.*стоит с 25 июля, попыток: 654/s);
  assert.match(draw(view), /nothing yet/);
});

test("the page counts what the journal and the ports say, not what a cell claims", async () => {
  const f = fixture();
  // work owed, a dead letter, and somebody waiting for a person — the three things worth seeing first
  f.medium.delivery.enqueue("spool-janitor", { idemKey: "owed", type: "task.ops.tick", body: "{}" });
  f.medium.journal.append({ runId: "PROJ-77", cell: "human-inbox", step: "do", executor: "code", ms: 1, outputHash: "", status: "needs_human", note: "нужен человек" });
  const hold = f.medium.budget.authorize("dashboard-test", 0.5);
  f.medium.budget.capture(hold.holdId, 0.25);

  const receipt = await (await f.open()).render({}, "tick:1");
  assert.equal(receipt.status, "ok", receipt.error ?? "");

  const state = JSON.parse(readFileSync(receipt.evidence.find((p) => p.endsWith("state.json")), "utf8"));
  assert.equal(state.totals.cells, 3);
  // Two, not one: the dashboard's own envelope is being processed while it looks, and `backlog` is
  // pending + processing. An observer that hid its own work would be lying about the wire to flatter
  // itself, so it counts — and the number is right again a moment later.
  assert.equal(state.totals.backlog, 2);
  assert.equal(state.totals.waitingForAPerson, 1);
  assert.equal(state.totals.spentUsd, 0.25, "what was actually spent, never the cap that was held");
  assert.equal(state.cells.find((c) => c.name === "human-inbox").waitingForAPerson, 1);

  const html = readFileSync(receipt.evidence.find((p) => p.endsWith(".html")), "utf8");
  assert.match(html, /\$0\.25/);
  assert.match(html, /Входящие/, "the nav came from the manifests");
  f.cleanup();
});

test("the nav is a projection, and every link is relative", () => {
  const view = {
    cells: [
      { name: "b", ui: { tab: "Second", order: 2 } },
      { name: "a", ui: { tab: "First", order: 1 } },
      { name: "quiet", ui: undefined },
    ],
  };
  assert.deepEqual(
    tabs(view).map((t) => t.tab),
    ["First", "Second"],
    "ordered by the declaration, and a cell without a tab is not in the nav",
  );
  // no host, no port: v2 shipped two tabs pointing at dead ports for a week, and this is why it cannot
  assert.equal(tabs(view)[0].url, "/cell/a/");
  assert.ok(!JSON.stringify(tabs(view)).includes("127.0.0.1"));
  assert.deepEqual(tabs({ cells: [] }), []);
});

test("a chain stands together in the order of its messages, and as high as its worst worker", () => {
  const c = (name, more = {}) => ({ name, domain: "d", backlog: 0, dead: 0, runsLastHour: 0, waitingForAPerson: 0, ...more });
  const totals = { cells: 4, backlog: 0, dead: 1, waitingForAPerson: 0, spentUsd: 0, limitUsd: 1 };
  const cells = [c("answer", { dead: 1 }), c("search"), c("courier"), c("write")];
  const at = (html) => [...html.matchAll(/class="chain">([^<]*(?:<b>[^<]*<\/b>)?)|\?cell=([a-z]+)/g)].map((m) => m[1] ?? m[2]);
  assert.deepEqual(at(draw({ cells, chains: [{ name: "letters", cells: ["search", "write", "answer"] }], totals })), ["chain: <b>letters</b>", "search", "write", "answer", "on their own, or for everybody", "courier"]);
  assert.deepEqual(at(draw({ cells, chains: [], totals })), ["answer", "courier", "search", "write"], "no chains, no headings");
  assert.ok(!draw({ cells, chains: [{ name: "<img>", cells: ["search", "write"] }], totals }).includes("<img>"));
});

test("a note from a cell is text on the page, never markup", () => {
  const html = draw({ cells: [{ name: "<img src=x onerror=alert(1)>", domain: "d", workflow: "w", backlog: 0, dead: 0, runsLastHour: 0, waitingForAPerson: 0 }], totals: { cells: 1, backlog: 0, dead: 0, waitingForAPerson: 0, spentUsd: 0, limitUsd: 1 } });
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /&lt;img/);
});

test("an empty organism renders, and says it is empty", () => {
  const html = draw({ cells: [], totals: { cells: 0, backlog: 0, dead: 0, waitingForAPerson: 0, spentUsd: 0, limitUsd: 0 } });
  assert.match(html, /there is nobody here/);
  // and it does not divide by a limit of zero
  assert.ok(!html.includes("NaN"));
});

test("cartridges switched off in this deployment are counted, not listed", () => {
  const html = draw({
    cells: [{ name: "lead-triage", domain: "d", workflow: "w", backlog: 0, dead: 0, runsLastHour: 0, waitingForAPerson: 0 }],
    totals: { cells: 1, disabled: 9, backlog: 0, dead: 0, waitingForAPerson: 0, spentUsd: 0, limitUsd: 1 },
  });
  assert.match(html, /1 worker · 9 more switched off here/);
  assert.ok(!html.includes("doc-search"));
});
