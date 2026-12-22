// The Google rail, exercised with no Google account: the worker reads a fixture when config names one,
// which is how the REAL worker protocol gets run offline. A cell you cannot exercise without somebody's
// credentials is a cell nobody will touch after the person who wrote it moves on.
//
// This suite came out of day-brief's on 2026-08-02, when collecting became its own verb.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, makeTick, parseManifest } from "@stem-cell/cell";

// Somebody has to consume what the rail produces, or the contact rule delivers to nobody and the
// payload never leaves the run. That somebody is day-brief in real life; here it is a stub, because
// what is being tested is that the collected data TRAVELS.
const REGISTRY = new StaticRegistry([
  { name: "day-collect", domain: "brief", workflow: "day-collect", consumes: ["task.brief.due"], produces: ["task.brief.collected"], cell_contract_version: 1 },
  { name: "brief-writer", domain: "brief", workflow: "w", consumes: ["task.brief.collected"], produces: [], cell_contract_version: 1 },
]);

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test("the manifest is the rail and only the rail: zero LLM, no budget, no effect", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.consumes, ["task.brief.due"]);
  assert.deepEqual(m.produces, ["task.brief.collected"]);
  assert.deepEqual(m.steps.map((s) => s.name), ["collect"]);
  assert.ok(!m.needs.includes("model"), "reading a calendar through a model is paying tokens for what a library does free");
  assert.ok(!m.needs.includes("budget"), "and a cell that cannot call a model cannot spend");
  // The cut's real prize: this half asks for no permission at all. corpus.egress belongs to the step
  // that hands fragments of a mailbox to a model, and that step is in day-brief.
  assert.deepEqual(m.effects, []);
  assert.deepEqual(m.health.paths, ["{{config.credentialsDir}}"], "credentials are declared, not assumed");
  assert.deepEqual(m.health.commands, ["python3"]);
});

// A machine without python3 is a machine where health refuses this cartridge (`commands = ["python3"]`),
// so the honest answer is to skip WITH the reason rather than to judge the machine. Found by the clean
// room on its first green-on-the-workstation run.
const hasPython = spawnSync("python3", ["--version"]).status === 0;

test(
  "a due tick collects, and what it collected goes on the wire for whoever writes the brief",
  { skip: hasPython ? false : "no python3 on this machine — the worker's declared runtime is missing, and health refuses this cartridge here" },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "sc3-collect-"));
    const clock = fixedClock(Date.parse("2026-08-01T06:00:00.000Z"));
    const collected = {
      date: "2026-08-01",
      meetings: [],
      mail: [{ from: "anna@example.lv", subject: "candidate shortlist" }],
      notCovered: ["eleven newsletters skipped"],
    };

    const medium = {
      delivery: new MemoryDelivery({ clock }),
      journal: new MemoryJournal(clock),
      budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
      clock,
    };

    const asShipped = await Cell.open({ cellRoot: CELL_ROOT, instanceRoot: root, medium, registry: REGISTRY });
    assert.equal(asShipped.enabled, false, "as shipped, this cartridge is off until someone completes OAuth");

    // The target's own say, in the layer that never ships: switch it on, and point the worker at a
    // fixture instead of Google. Both are DEPLOYMENT decisions, which is why that layer exists.
    mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
    const fixture = join(root, "collected.json");
    writeFileSync(fixture, JSON.stringify(collected));
    writeFileSync(join(root, "out", "config", "cells", "day-collect.json"), JSON.stringify({ enabled: true, fixture }));
    const live = await Cell.open({ cellRoot: CELL_ROOT, instanceRoot: root, medium, registry: REGISTRY });
    assert.equal(live.enabled, true, "the target switched it on without touching the package");

    const tick = makeTick({ type: "task.brief.due", period: "day", nowMs: clock.now() });
    live.offer(tick);
    const [receipt] = await live.pump(1);

    assert.equal(receipt.status, "ok", receipt.error ?? "");
    assert.deepEqual(receipt.steps.map((s) => s.name), ["collect"]);
    assert.equal(receipt.costUsd, 0, "the rail spends nothing — that is what makes an outage here cheap");
    assert.equal(receipt.emitted.length, 1, "produces[] has one type, so layer 2 emits it — no cell code involved");

    // What actually reached the wire — the counts the verifier downstream checks a brief against, and
    // the mail fragment that is the whole reason the brief cell needs corpus.egress and this one does not.
    const claimed = medium.delivery.claimNext("brief-writer");
    assert.ok(claimed, "the contact rule delivered it; nobody named a recipient");
    const payload = JSON.parse(claimed.body).metadata["stemcell.payload"];
    assert.equal(payload.counts.meetings, 0);
    assert.equal(payload.counts.mail, 1);
    assert.deepEqual(payload.notCovered, ["eleven newsletters skipped"]);
    assert.equal(payload.date, "2026-08-01");

    medium.budget.close();
    rmSync(root, { recursive: true, force: true });
  },
);

/** Ask the worker's own module, in its own language. The Google libraries are imported late, so none are needed. */
const python = (code, env = {}) => {
  const p = spawnSync("python3", ["-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(join(CELL_ROOT, "steps"))})\nimport collect\nfrom zoneinfo import ZoneInfo\n${code}`], { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim();
};
const skip = hasPython ? false : "no python3 on this machine";

test("the day asked of the calendar is the owner's day, also when the clocks change", { skip }, () => {
  const day = (d, zone) => python(`print(*(t.isoformat() for t in collect.day_window("${d}", ZoneInfo("${zone}"))))`).split(" ");
  assert.deepEqual(day("2026-08-01", "Europe/Riga"), ["2026-08-01T00:00:00+03:00", "2026-08-02T00:00:00+03:00"]);
  assert.deepEqual(day("2026-10-25", "Europe/Riga"), ["2026-10-25T00:00:00+03:00", "2026-10-26T00:00:00+02:00"], "a day of 25 hours is still one day");
});

test("a credentials folder under ~ is found: the person is told which real file is missing", { skip }, () => {
  const home = mkdtempSync(join(tmpdir(), "sc3-home-"));
  const p = spawnSync("python3", ["-B", join(CELL_ROOT, "steps", "collect.py")], { encoding: "utf8", env: { ...process.env, HOME: home }, input: JSON.stringify({ config: { credentialsDir: "~/.config/google", timezone: "Europe/Riga" }, input: {} }) });
  const said = JSON.parse(p.stdout);
  assert.equal(said.needsHuman, true);
  assert.ok(said.error.includes(join(home, ".config/google", "credentials.json")), said.error);
  rmSync(home, { recursive: true, force: true });
});
