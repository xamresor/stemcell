// The exposition, checked as a FORMAT and as a set of claims — because a metrics endpoint has two
// distinct ways of being useless. It can be unparseable, and it can parse beautifully while reporting
// numbers that are not true. The second one is worse: it makes a dashboard that reassures.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, MemoryDelivery, MemoryJournal, fixedClock } from "@stem-cell/medium";
import { METRICS_CONTENT_TYPE, renderMetrics } from "../src/metrics.js";

/** Parse the text exposition back, so the assertions are about numbers rather than substrings. */
function parse(text: string): { samples: Map<string, number>; families: Set<string>; types: Map<string, string> } {
  const samples = new Map<string, number>();
  const families = new Set<string>();
  const types = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("# TYPE ")) {
      const [, , name, type] = line.split(/\s+/);
      types.set(name!, type!);
      continue;
    }
    if (line.startsWith("# HELP ")) {
      families.add(line.split(/\s+/)[2]!);
      continue;
    }
    assert.ok(!line.startsWith("#"), `an unknown comment line would confuse a scraper: ${line}`);
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?)\s+(-?[\d.eE+]+)$/.exec(line);
    assert.ok(m, `not a valid sample line: ${JSON.stringify(line)}`);
    samples.set(m[1]!, Number(m[2]));
  }
  return { samples, families, types };
}

function fixture(): { journal: MemoryJournal; delivery: MemoryDelivery; budget: Ledger; clock: ReturnType<typeof fixedClock>; dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "sc3-metrics-"));
  const clock = fixedClock();
  const budget = new Ledger(join(dir, "out", "budget.sqlite"), { limitUsd: 5, clock });
  return {
    journal: new MemoryJournal(clock),
    delivery: new MemoryDelivery({ clock }),
    budget,
    clock,
    dir,
    cleanup: () => {
      budget.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the exposition parses, every family is declared, and nothing is a bare comment", () => {
  const f = fixture();
  f.delivery.enqueue("worker", { idemKey: "a", type: "t", body: "{}" });
  const text = renderMetrics({
    cells: [{ name: "worker", enabled: true, maxRunsPerHour: 20 }],
    journal: f.journal,
    delivery: f.delivery,
    budget: f.budget,
    nowMs: f.clock.now(),
    version: "3.3.0",
  });

  const { samples, families, types } = parse(text);
  for (const key of samples.keys()) {
    const name = key.split("{")[0]!;
    assert.ok(families.has(name), `${name} has samples but no # HELP — a scraper will take it, a human will not know what it is`);
    assert.ok(types.has(name), `${name} has no # TYPE`);
  }
  assert.equal(samples.get("stemcell_up"), 1);
  assert.equal(samples.get('stemcell_build_info{version="3.3.0"}'), 1);
  assert.equal(METRICS_CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8");
  f.cleanup();
});

test("the numbers are the same ones the console would show", () => {
  const f = fixture();
  // two owed, one buried, one waiting on a person, and some money gone
  f.delivery.enqueue("worker", { idemKey: "a", type: "t", body: "{}" });
  f.delivery.enqueue("worker", { idemKey: "b", type: "t", body: "{}" });
  const poison = f.delivery.claimNext("worker")!;
  for (let i = 0; i < 10; i++) if (f.delivery.fail(poison.seq) === "dead") break;

  f.journal.append({ runId: "r1", cell: "worker", step: "ask", executor: "ai", ms: 5, outputHash: "h", status: "needs_human", note: "a person must choose" });
  const hold = f.budget.authorize("worker", 0.5)!;
  f.budget.capture(hold.holdId, 0.25);

  const { samples } = parse(
    renderMetrics({
      cells: [{ name: "worker", enabled: true, maxRunsPerHour: 20 }, { name: "idle", enabled: false }],
      journal: f.journal,
      delivery: f.delivery,
      budget: f.budget,
      nowMs: f.clock.now(),
    }),
  );

  assert.equal(samples.get('stemcell_backlog{cell="worker"}'), 1, "the buried one is no longer owed");
  assert.equal(samples.get('stemcell_dead_letters{cell="worker"}'), 1);
  assert.equal(samples.get('stemcell_waiting_for_human{cell="worker"}'), 1);
  assert.equal(samples.get('stemcell_runs_last_hour{cell="worker"}'), 1);
  assert.equal(samples.get('stemcell_max_runs_per_hour{cell="worker"}'), 20);
  assert.equal(samples.get('stemcell_cell_enabled{cell="idle"}'), 0, "a switched-off cell is a 0, not an absence");
  assert.equal(samples.has('stemcell_max_runs_per_hour{cell="idle"}'), false, "no declared ceiling means no sample, not a zero ceiling");
  assert.equal(samples.get("stemcell_budget_spent_usd"), 0.25);
  assert.equal(samples.get("stemcell_budget_limit_usd"), 5);
  assert.equal(samples.get("stemcell_budget_remaining_usd"), 4.75);
  assert.equal(samples.get("stemcell_cells"), 2);
  f.cleanup();
});

// A cell name is a label value, and a label value is quoted. Cell names are ours today; the exposition
// still has to be well-formed if one ever contains a quote, because a broken line breaks the whole scrape
// and not just that cell.
test("a label value that needs escaping does not break the scrape", () => {
  const f = fixture();
  const text = renderMetrics({ cells: [{ name: 'we"ird\\one' }], journal: f.journal, nowMs: f.clock.now() });
  assert.match(text, /stemcell_cell_enabled\{cell="we\\"ird\\\\one"\} 1/);
  parse(text); // the real assertion: it still parses
  f.cleanup();
});

test("no delivery and no budget means those lines are absent, not zero", () => {
  const f = fixture();
  const { samples, families } = parse(renderMetrics({ cells: [{ name: "worker" }], journal: f.journal, nowMs: f.clock.now() }));
  assert.equal(families.has("stemcell_backlog"), false, "a backlog of zero from a door that cannot see the wire is a lie");
  assert.equal(families.has("stemcell_budget_limit_usd"), false);
  assert.equal(samples.get("stemcell_up"), 1, "but the door still says it is alive");
  f.cleanup();
});

test("money nobody knows the price of has its own gauge, and so has the day's limit", () => {
  const f = fixture();
  f.budget.assume(f.budget.authorize("worker:think:1", 0.5)!.holdId);
  const look = (budget: Ledger) => parse(renderMetrics({ cells: [], journal: f.journal, budget, nowMs: f.clock.now() })).samples;
  assert.equal(look(f.budget).get("stemcell_budget_assumed_usd"), 0.5);
  assert.equal(look(f.budget).get("stemcell_budget_spent_usd"), 0);
  assert.equal(look(f.budget).has("stemcell_budget_day_limit_usd"), false);
  const daily = new Ledger(join(f.dir, "out", "budget.sqlite"), { clock: f.clock, dayLimitUsd: 2 });
  assert.equal(look(daily).get("stemcell_budget_day_limit_usd"), 2);
  daily.close();
  f.cleanup();
});
