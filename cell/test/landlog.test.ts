// The landing stopwatch. What is tested here is not arithmetic — it is the refusal to flatter: a
// landing whose human half nobody entered must SAY it is only half a number.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUMAN_STAGES, LandingLog, humanMs, medianByStage, parseDuration, summarize } from "../src/landlog.js";

let tick = Date.parse("2026-08-01T06:00:00.000Z");
/** A stage record as the log stores it — the timestamp is what orders stages within one landing. */
const stage = (landing: string, name: string, kind: "machine" | "human", ms: number, ok = true) => ({
  ts: new Date((tick += 1000)).toISOString(),
  landing,
  id: "stem-cell-organism",
  version: "3.0.0",
  stage: name,
  kind,
  ms,
  ok,
});

test("the log is append-only and survives a partial landing", () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-landlog-"));
  const log = new LandingLog(join(root, "state", "landings.jsonl"));
  log.append(stage("L1", "unpack", "machine", 20));
  log.append(stage("L1", "verify", "machine", 18, false));
  // no switch, no pin: the landing was refused. The evidence of how far it got is still there.
  const [l] = summarize(log.read());
  assert.equal(l!.ok, false);
  assert.deepEqual(l!.stages.map((s) => s.stage), ["unpack", "verify"]);
  rmSync(root, { recursive: true, force: true });
});

test("machine and human time are counted apart, and a missing human half is declared", () => {
  const machineOnly = summarize([stage("L1", "install", "machine", 2_600), stage("L1", "switch", "machine", 1)]);
  assert.equal(machineOnly[0]!.humanRecorded, false, "this is the number that lies if nobody says so");
  assert.equal(machineOnly[0]!.totalMs, 2_601);

  // the real measurement from v2: 1.5 s of machine time against 2 h 35 m of wall clock
  const both = summarize([
    stage("L2", "install", "machine", 1_500),
    stage("L2", "thinking", "human", 95 * 60_000),
    stage("L2", "negotiating", "human", 60 * 60_000),
  ]);
  assert.equal(both[0]!.humanRecorded, true);
  assert.equal(both[0]!.machineMs, 1_500);
  assert.equal(both[0]!.humanMs, 155 * 60_000);
  assert.equal(humanMs(both[0]!.totalMs), "2h 35m", "the number a client would recognise");
});

test("the median is a median: one pathological landing neither flatters nor ruins the picture", () => {
  const rows = [
    ...[10, 10, 10].map((ms, i) => stage(`L${i}`, "verify", "machine", ms)),
    stage("Lbad", "verify", "machine", 10_000), // one landing on a machine that was swapping
  ];
  const [v] = medianByStage(summarize(rows));
  assert.equal(v!.stage, "verify");
  assert.equal(v!.n, 4);
  assert.equal(v!.medianMs, 10, "a mean would report 2.5s and send somebody optimising the wrong thing");
});

test("stages are ordered slowest first, because that list is a work queue", () => {
  const rows = summarize([stage("L1", "verify", "machine", 20), stage("L1", "install", "machine", 3_000), stage("L1", "waiting", "human", 7_200_000)]);
  assert.deepEqual(
    medianByStage(rows).map((m) => m.stage),
    ["waiting", "install", "verify"],
    "the human stage on top is the usual and the honest answer",
  );
});

test("what a person types is what a person types", () => {
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration("45m"), 2_700_000);
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("1.5h"), 5_400_000);
  assert.equal(parseDuration("250"), 250);
  assert.equal(parseDuration("two hours"), undefined, "a refusal beats recording a zero");
  assert.equal(parseDuration(""), undefined);
});

test("the human stages are named, so that forgetting one is visible", () => {
  assert.deepEqual([...HUMAN_STAGES], ["thinking", "planning", "negotiating", "waiting", "preparation"]);
});
