// The sweep, as a pure function: signals in, verdicts out. The five cases are v2's, re-expressed against
// the shape the signals arrive in now — declared observations rather than files the cell opened itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "@stem-cell/cell";
import runSweep, { danglingConsumes, emissionsFor, sweepOnce, VERDICT_TYPES, type NurseSettings, type NurseState } from "../steps/sweep.js";

const SETTINGS: NurseSettings = { stallAfterMs: 10 * 60_000, complexityMax: 3, codifiabilityMin: 0.8 };
const NOW = Date.parse("2026-08-02T12:00:00.000Z");
const fresh: NurseState = { sweep: 0, cells: {} };

const cell = (o: Partial<Parameters<typeof sweepOnce>[1][number]> = {}) => ({
  name: "worker",
  backlog: 0,
  dead: 0,
  lastEventTs: new Date(NOW - 1000).toISOString(),
  ...o,
});

const kinds = (rows: ReturnType<typeof sweepOnce>["rows"]) => emissionsFor(rows).map((e) => e.type);

test("complexity is read from the workflow, and said ONCE per episode", () => {
  const big = cell({ complexity: 5 });
  const first = sweepOnce(fresh, [big], [], SETTINGS, NOW);
  assert.deepEqual(kinds(first.rows), [VERDICT_TYPES.complexity]);
  assert.match(first.rows[0]!.advisories[0]!.detail, /5 > complexity_max=3/);

  // the same cell, still too complex: the condition holds, so there is no new news
  const second = sweepOnce(first.nextState, [big], [], SETTINGS, NOW);
  assert.deepEqual(kinds(second.rows), []);

  // cut into two, and a future episode may speak again
  const third = sweepOnce(second.nextState, [cell({ complexity: 2 })], [], SETTINGS, NOW);
  assert.deepEqual(kinds(third.rows), []);
  const fourth = sweepOnce(third.nextState, [big], [], SETTINGS, NOW);
  assert.deepEqual(kinds(fourth.rows), [VERDICT_TYPES.complexity]);
});

test("codability is MEASURED, per step, and insufficient evidence stays silent", () => {
  const stable = cell({ stability: [{ step: "draft", executor: "ai", measured: 0.9 }] });
  assert.deepEqual(kinds(sweepOnce(fresh, [stable], [], SETTINGS, NOW).rows), [VERDICT_TYPES.codable]);

  // undefined is "we have not looked enough", which is not a verdict and must not arm the latch
  const unknown = cell({ stability: [{ step: "draft", executor: "ai" }] });
  const quiet = sweepOnce(fresh, [unknown], [], SETTINGS, NOW);
  assert.deepEqual(kinds(quiet.rows), []);
  // …and once the evidence arrives, it speaks
  assert.deepEqual(kinds(sweepOnce(quiet.nextState, [stable], [], SETTINGS, NOW).rows), [VERDICT_TYPES.codable]);

  // a step that is already code is not a crystallization candidate however stable it is
  const already = cell({ stability: [{ step: "verify", executor: "code", measured: 1 }] });
  assert.deepEqual(kinds(sweepOnce(fresh, [already], [], SETTINGS, NOW).rows), []);
});

// The tightening of 2026-08-02, and the reason maturation.ts is a gene now rather than engine code.
//
// Stability says a step keeps producing the same answer. That is necessary and nowhere near
// sufficient: a step can be perfectly stable and have no code path that reproduces it, and calling
// that "codable" is a guess wearing a measurement's clothes. With `promotionWindow` configured the
// shadow window decides. SETTINGS above deliberately omits it — that is the documented downgrade for
// a deployment with no shadow runs yet, and the next test pins what it must say about itself.
test("with a promotion window, stability ALONE no longer earns the word codable", () => {
  const WITH_WINDOW: NurseSettings = { ...SETTINGS, promotionWindow: 10 };
  const stableOnly = cell({ stability: [{ step: "draft", executor: "ai", measured: 1 }] });
  assert.deepEqual(kinds(sweepOnce(fresh, [stableOnly], [], WITH_WINDOW, NOW).rows), [], "never shadowed is not proof, however stable");

  const started = cell({ stability: [{ step: "draft", executor: "ai", measured: 1, shadow: { judged: 4, matched: 4 } }] });
  assert.deepEqual(kinds(sweepOnce(fresh, [started], [], WITH_WINDOW, NOW).rows), [], "evidence started but thin is still unknown");

  const dirty = cell({ stability: [{ step: "draft", executor: "ai", measured: 1, shadow: { judged: 10, matched: 9 } }] });
  assert.deepEqual(kinds(sweepOnce(fresh, [dirty], [], WITH_WINDOW, NOW).rows), [], "one mismatch loses the whole window");

  const proven = cell({ stability: [{ step: "draft", executor: "ai", measured: 1, shadow: { judged: 10, matched: 10 } }] });
  const said = sweepOnce(fresh, [proven], [], WITH_WINDOW, NOW);
  assert.deepEqual(kinds(said.rows), [VERDICT_TYPES.codable]);
  assert.match(said.rows[0]!.advisories[0]!.detail, /reproduced it 10\/10 times/, "and the advisory names the evidence, not just the verdict");
});

// Found 2026-12-23: she looked at steps with the executor "ai" only, and a step with a draft beside it is "shadow". So
// the one kind of step that has this evidence was the one she never spoke about.
test("a draft that proved itself in the shadow is announced, however different its answers were", () => {
  const WITH_WINDOW: NurseSettings = { ...SETTINGS, promotionWindow: 10 };
  const judged = (matched: number, unsure = 0) => cell({ stability: [{ step: "judge", executor: "shadow", measured: 0.1, shadow: { judged: 10, matched, ...(unsure ? { unsure } : {}) } }] });
  const said = sweepOnce(fresh, [judged(10, 4)], [], WITH_WINDOW, NOW);
  assert.deepEqual(kinds(said.rows), [VERDICT_TYPES.codable]);
  assert.match(said.rows[0]!.advisories[0]!.detail, /10\/10 times.*not sure 4 time/);
  const missed = sweepOnce(said.nextState, [judged(9)], [], WITH_WINDOW, NOW);
  assert.deepEqual(kinds(missed.rows), []);
  assert.deepEqual(kinds(sweepOnce(missed.nextState, [judged(10)], [], WITH_WINDOW, NOW).rows), [VERDICT_TYPES.codable], "and again once it has recovered");
  assert.deepEqual(kinds(sweepOnce(fresh, [judged(9)], [], { ...WITH_WINDOW, promotionAgreeAt: 0.9 }, NOW).rows), [VERDICT_TYPES.codable], "an owner may accept less than all");
});

test("without a promotion window it falls back to stability, and SAYS that is what it did", () => {
  const stableOnly = cell({ stability: [{ step: "draft", executor: "ai", measured: 1 }] });
  const said = sweepOnce(fresh, [stableOnly], [], SETTINGS, NOW);
  assert.deepEqual(kinds(said.rows), [VERDICT_TYPES.codable]);
  assert.match(said.rows[0]!.advisories[0]!.detail, /STABILITY ALONE, never shadowed, so this is not proof/);
});

test("a silent cell with queued work alerts after hysteresis, and an exhausted pool pauses everyone", () => {
  const silent = cell({ backlog: 5, lastEventTs: new Date(NOW - 11 * 60_000).toISOString() });
  const one = sweepOnce(fresh, [silent], [], SETTINGS, NOW);
  assert.deepEqual(kinds(one.rows), [], "one bad sweep is a blink, not news");
  const two = sweepOnce(one.nextState, [silent], [], SETTINGS, NOW);
  assert.deepEqual(kinds(two.rows), [VERDICT_TYPES.unhealthy]);
  assert.equal(two.rows[0]!.transition!.to, "stalled");

  // the pool is organism-wide: when it is spent everybody sleeps, which is a fact about the organism
  const paused = sweepOnce(fresh, [cell()], [], SETTINGS, NOW, true);
  assert.deepEqual(kinds(paused.rows), [VERDICT_TYPES.unhealthy]);
  assert.equal(paused.rows[0]!.transition!.to, "paused");
});

test("a standing trouble code alerts once, and healing drops the latch", () => {
  const dtc = { cell: "worker", code: "P1-forge-rejected", step: "draft", count: 2, signature: "sig", state: "confirmed" };
  const one = sweepOnce(fresh, [cell()], [dtc], SETTINGS, NOW);
  assert.deepEqual(kinds(one.rows), [VERDICT_TYPES.diagnostic]);
  const two = sweepOnce(one.nextState, [cell()], [dtc], SETTINGS, NOW);
  assert.deepEqual(kinds(two.rows), [], "still standing is not new news");

  const healed = sweepOnce(two.nextState, [cell()], [], SETTINGS, NOW);
  assert.deepEqual(kinds(healed.rows), []);
  // …and a recurrence speaks again, because the latch dropped when the condition cleared
  assert.deepEqual(kinds(sweepOnce(healed.nextState, [cell()], [dtc], SETTINGS, NOW).rows), [VERDICT_TYPES.diagnostic]);
});

test("a workflow nobody could read is UNKNOWN, and the latch survives the gap", () => {
  const big = cell({ complexity: 5 });
  const one = sweepOnce(fresh, [big], [], SETTINGS, NOW);
  assert.deepEqual(kinds(one.rows), [VERDICT_TYPES.complexity]);
  // the registry could not tell us how many steps it has: not zero, not "fine" — unknown
  const blind = sweepOnce(one.nextState, [cell({})], [], SETTINGS, NOW); // no complexity field at all = the registry did not say
  assert.deepEqual(kinds(blind.rows), []);
  // the gap must not have re-armed anything: the same cell, still too complex, is still not news
  assert.deepEqual(kinds(sweepOnce(blind.nextState, [big], [], SETTINGS, NOW).rows), []);
});

test("she never diagnoses herself, and says nothing about a healthy organism", () => {
  const calm = sweepOnce(fresh, [cell(), cell({ name: "other" })], [], SETTINGS, NOW);
  assert.deepEqual(kinds(calm.rows), []);
  assert.equal(calm.nextState.sweep, 1);
  assert.deepEqual(Object.keys(calm.nextState.cells).sort(), ["other", "worker"]);
});


// ── wiring: a fact, not a verdict (rule changed 2026-08-19) ───────────────────
//
// The rule, in Romans's words: a cell's job is to produce its artifacts and announce its event, and
// nothing beyond that is its concern. So a cell nobody feeds is not broken — it is idle, and idle needs no
// person's signature. The fact stays visible (`npm run graph`, and `waitsForNobody` in this cell's run
// record); what stopped is the verdict, the deadline and the question.
//
// Both directions now read the same way: announcing a type nobody consumes was settled as normal on
// 2026-08-02, and waiting for a type nobody announces joined it today.

test("a cell waiting for a type nobody announces is a FACT, and no longer a verdict", () => {
  const orphan = cell({ name: "waiter", consumes: ["task.nobody.sends_this"], produces: [] });

  // computable, and still true
  assert.deepEqual(danglingConsumes([orphan]), [{ cell: "waiter", type: "task.nobody.sends_this" }]);

  // …and it produces nothing for a person to sign
  assert.deepEqual(kinds(sweepOnce(fresh, [orphan], [], SETTINGS, NOW).rows), []);
  const twice = sweepOnce(sweepOnce(fresh, [orphan], [], SETTINGS, NOW).nextState, [orphan], [], SETTINGS, NOW);
  assert.deepEqual(kinds(twice.rows), [], "and it stays silent on every later sweep");
});

test("an organism upgraded from an older release stops repeating the question it used to ask", () => {
  // A latch left by the old verdict must clear itself, or the nurse would keep the episode open forever
  // on a state file written before the rule changed.
  const orphan = cell({ name: "waiter", consumes: ["task.nobody.sends_this"], produces: [] });
  const seeded = sweepOnce(fresh, [orphan], [], SETTINGS, NOW).nextState;
  const stale = { ...seeded, cells: { waiter: { ...seeded.cells["waiter"]!, commands: { "wiring:task.nobody.sends_this": true } } } };
  const after = sweepOnce(stale, [orphan], [], SETTINGS, NOW);
  assert.deepEqual(kinds(after.rows), [], "clearing a stale latch is not news either");
  assert.equal(after.nextState.cells["waiter"]!.commands["wiring:task.nobody.sends_this"], false);
});

test("a type nobody LISTENS to is deliberately not reported", () => {
  // Settled 2026-08-02: announcing something nobody consumes yet is normal. A nurse who cries about it
  // is a nurse people stop reading — and the dangling-produce list is what `npm run graph` is for.
  const talker = cell({ name: "talker", consumes: [], produces: ["task.nobody.wants_this"] });
  assert.deepEqual(danglingConsumes([talker]), []);
  assert.deepEqual(kinds(sweepOnce(fresh, [talker], [], SETTINGS, NOW).rows), []);
});

test("a pool eaten up by calls of unknown price is an empty pool", async () => {
  const sweep = async (assumedUsd: number): Promise<string[]> => {
    const root = mkdtempSync(join(tmpdir(), "sc3-nurse-"));
    const look = { cells: [cell()], scheduled: [], totals: { spentUsd: 4.8, assumedUsd, limitUsd: 5 } };
    const res = await runSweep({ cell: "nurse", config: {}, state: { look }, paths: { cellOut: root } } as unknown as StepContext);
    rmSync(root, { recursive: true, force: true });
    return (res.output as { emit: { type: string }[] }).emit.map((e) => e.type);
  };
  assert.deepEqual(await sweep(0.1), []);
  assert.deepEqual(await sweep(0.2), [VERDICT_TYPES.unhealthy]);
});

test("the sweep records who waits for nobody, and counts the schedule and her own verdicts as somebody", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-nurse-"));
  const look = {
    cells: [
      cell({ name: "waiter", consumes: ["task.nobody.sends_this"], produces: [] }),
      cell({ name: "timed", consumes: ["task.brief.due"], produces: [] }),
      cell({ name: "inbox", consumes: [VERDICT_TYPES.diagnostic], produces: [] }),
      cell({ name: "nurse", consumes: ["task.ops.sweep_due"], produces: [VERDICT_TYPES.diagnostic] }),
    ],
    scheduled: ["task.brief.due", "task.ops.sweep_due"],
  };
  const res = await runSweep({ cell: "nurse", config: {}, state: { look }, paths: { cellOut: root } } as unknown as StepContext);
  const out = res.output as { waitsForNobody: unknown; emit: unknown[] };
  assert.deepEqual(out.waitsForNobody, [{ cell: "waiter", type: "task.nobody.sends_this" }]);
  assert.deepEqual(out.emit, [], "on the record, and still nothing for a person to sign");
  rmSync(root, { recursive: true, force: true });
});

// Code that the machine writes itself (2026-12-23).
const LEARNS: NurseSettings = { ...SETTINGS, promotionWindow: 10, rewrite: { rewriteAt: 0.2, rewriteRuns: 10, rewriteUsd: 20 } };
const learner = (code: object, shadow = { judged: 0, matched: 0 }) => cell({ stability: [{ step: "draft", executor: "ai", shadow, code: { version: 0, runs: 12, usd: 1, examples: 12, ...code } }] });
const smith = { ...cell({ consumes: ["task.ops.codability_moved"] }), name: "step-smith" };
const decider = { ...cell({ consumes: ["task.ops.step_codifiable"] }), name: "step-switch" };

test("that code is due is said once for each try, and only while somebody is there who writes it", () => {
  assert.deepEqual(kinds(sweepOnce(fresh, [learner({})], [], LEARNS, NOW).rows), []);
  const first = sweepOnce(fresh, [learner({}), smith], [], LEARNS, NOW);
  assert.deepEqual(kinds(first.rows), [VERDICT_TYPES.moved]);
  assert.deepEqual(emissionsFor(first.rows)[0]!.payload, { cell: "worker", step: "draft", version: 0, runs: 12, usd: 1, examples: 12, detail: "code-check: its model has answered 12 time(s) for $1.00, and nobody has written code from that yet" });
  const second = sweepOnce(first.nextState, [learner({ runs: 13 }), smith], [], LEARNS, NOW);
  assert.deepEqual(kinds(second.rows), []);
  // tried at noon, and since then the world has changed
  const tried = { state: "trying" as const, version: 1, tried: "2026-12-23T12:00:00.000Z", was: 1, now: 0.5 };
  const third = sweepOnce(second.nextState, [learner(tried), smith], [], LEARNS, NOW);
  assert.deepEqual(kinds(third.rows), [VERDICT_TYPES.moved]);
  assert.deepEqual(Object.keys(third.nextState.cells.worker!.commands), ["codable:draft:1", "moved:draft:2026-12-23T12:00:00.000Z"].filter((k) => k in third.nextState.cells.worker!.commands), "the latch of the older try is gone");
});

test("a clean window of a new version is news of its own, and what somebody has decided is not asked again", () => {
  const clean = { judged: 10, matched: 10 };
  const v1 = sweepOnce(fresh, [learner({ state: "trying", version: 1, now: 1 }, clean), decider], [], LEARNS, NOW);
  assert.deepEqual(kinds(v1.rows), [VERDICT_TYPES.codable]);
  assert.deepEqual((({ version, shadow_judged, shadow_unsure }) => [version, shadow_judged, shadow_unsure])(emissionsFor(v1.rows)[0]!.payload), [1, 10, 0]);
  assert.deepEqual(kinds(sweepOnce(v1.nextState, [learner({ state: "trying", version: 1, now: 1 }, clean), decider], [], LEARNS, NOW).rows), []);
  assert.deepEqual(kinds(sweepOnce(v1.nextState, [learner({ state: "trying", version: 2, now: 1 }, clean), decider], [], LEARNS, NOW).rows), [VERDICT_TYPES.codable]);
  assert.deepEqual(kinds(sweepOnce(fresh, [learner({ state: "on", version: 1 }, clean), decider], [], LEARNS, NOW).rows), []);
  assert.deepEqual(kinds(sweepOnce(fresh, [learner({ state: "off", version: 1 }, clean), decider], [], LEARNS, NOW).rows), []);
  assert.deepEqual(kinds(sweepOnce(fresh, [learner({ state: "on", version: 1, back: true }, clean), decider], [], LEARNS, NOW).rows), [VERDICT_TYPES.codable], "it had lost its place and has proved itself again");
});

test("said to nobody, it is said again on the day somebody is there to decide", () => {
  const clean = { judged: 10, matched: 10 };
  const alone = sweepOnce(fresh, [learner({}, clean)], [], LEARNS, NOW);
  assert.deepEqual(kinds(alone.rows), [VERDICT_TYPES.codable]);
  assert.deepEqual(kinds(sweepOnce(alone.nextState, [learner({}, clean)], [], LEARNS, NOW).rows), []);
  assert.deepEqual(kinds(sweepOnce(alone.nextState, [learner({}, clean), decider], [], LEARNS, NOW).rows), [VERDICT_TYPES.codable]);
});
