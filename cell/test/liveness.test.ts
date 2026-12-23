// Liveness — and specifically the distinction the whole thing exists for: a copy that is GONE and a copy
// that is SILENT are not the same problem and must not get the same treatment.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY_LIMIT_MS, Liveness, MISSED_BEATS, copiesOf, heartbeatDir, judgeCopies, pidAlive, readHeartbeats, type Heartbeat } from "../src/liveness.js";

const fresh = (): { root: string; cleanup(): void } => {
  const root = mkdtempSync(join(tmpdir(), "sc3-live-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

test("a heartbeat lands on disk the moment a process starts, before it has done anything", () => {
  const { root, cleanup } = fresh();
  const l = new Liveness(root, "worker:2", "cell");
  const [beat] = readHeartbeats(root);
  assert.ok(beat, "a copy that has started but not yet worked must still be visible");
  assert.equal(beat.id, "worker:2");
  assert.equal(beat.role, "cell");
  assert.equal(beat.pid, process.pid);
  assert.equal(beat.handled, 0);
  l.stop();
  cleanup();
});

test("a clean stop removes the file — asked to leave is not the same as gone quiet", () => {
  const { root, cleanup } = fresh();
  const l = new Liveness(root, "worker:1", "cell");
  assert.equal(readHeartbeats(root).length, 1);
  l.stop();
  assert.deepEqual(readHeartbeats(root), [], "a stopped copy must not be reported as a dead one");
  cleanup();
});

test("an idle loop does not write on every pass, but work always does", () => {
  const { root, cleanup } = fresh();
  let t = 1_000_000;
  const l = new Liveness(root, "worker:1", "cell", 15_000, () => t);
  const beatAt = (): string => readHeartbeats(root)[0]!.beatAt;

  const first = beatAt();
  t += 2000;
  l.beat(0);
  assert.equal(beatAt(), first, "an idle pass two seconds later is not news");

  t += 1;
  l.beat(3);
  assert.notEqual(beatAt(), first, "work is always news");
  assert.equal(readHeartbeats(root)[0]!.handled, 3);

  const second = beatAt();
  t += 15_001;
  l.beat(0);
  assert.notEqual(beatAt(), second, "and an idle copy still says so once per interval");
  l.stop();
  cleanup();
});

const beat = (over: Partial<Heartbeat> = {}): Heartbeat => ({
  id: "worker:1",
  pid: 4242,
  startedAt: "2026-08-02T10:00:00.000Z",
  beatAt: "2026-08-02T10:00:00.000Z",
  role: "cell",
  everyMs: 15_000,
  handled: 0,
  ...over,
});

const NOW = Date.parse("2026-08-02T10:00:00.000Z");

test("a copy beating on time is alive", () => {
  const [s] = judgeCopies([beat()], NOW + 5_000, () => true);
  assert.equal(s!.state, "alive");
});

test("a copy whose process is gone is GONE, however recent its last beat", () => {
  const [s] = judgeCopies([beat()], NOW + 1_000, () => false);
  assert.equal(s!.state, "gone");
  assert.match(s!.detail, /died and left its heartbeat behind/);
  assert.equal(s!.unit, "stem-cell-cell@worker:1", "and the report names the unit that brings it back");
});

// The one that matters. Before this existed, a wedged copy was indistinguishable from a quiet one, and
// the only thing that moved its work along was the lease handing it to somebody else.
test("a copy that is RUNNING and not beating is SILENT, which is not the same as dead", () => {
  const late = NOW + 15_000 * MISSED_BEATS + 1;
  const [s] = judgeCopies([beat()], late, () => true);
  assert.equal(s!.state, "silent");
  assert.match(s!.detail, /alive but has not beaten/);
  assert.match(s!.detail, /hung, not dead/);
});

test("one missed beat is a slow disk, not a verdict", () => {
  const [s] = judgeCopies([beat()], NOW + 15_000 + 1, () => true);
  assert.equal(s!.state, "alive", `${MISSED_BEATS} missed beats is the threshold, and one is not it`);
});

test("the door, the console and the pump get their own units named", () => {
  const [d, c, p] = judgeCopies([beat({ id: "door", role: "door" }), beat({ id: "console", role: "console" }), beat({ id: "pump", role: "pump" })], NOW, () => true);
  assert.equal(d!.unit, "stem-cell-door");
  assert.equal(c!.unit, "stem-cell-console");
  assert.equal(p!.unit, "stem-cell-pump");
});

// In a jail a process counts from 1, and number 2 outside is somebody else (2026-12-23).
test("whether it is there does not depend on its number: the lock beside the heartbeat goes with the process", () => {
  const { root, cleanup } = fresh();
  const mine = new Liveness(root, "worker:1", "cell");
  const states = () => copiesOf(root).map((c) => [c.id, c.state]);
  const start = `import { Liveness } from ${JSON.stringify(join(import.meta.dirname, "..", "src", "liveness.ts"))}; for (const id of ["worker:1", "worker:2"]) new Liveness(${JSON.stringify(root)}, id, "cell"); process.kill(process.pid, "SIGKILL");`;
  spawnSync(process.execPath, [...process.execArgv, "--import", "tsx", "--input-type=module", "-e", start], { cwd: import.meta.dirname });
  assert.deepEqual(states(), [["worker:1", "alive"], ["worker:2", "gone"]], "one name used twice: the first process is still there");
  mine.stop();
  assert.deepEqual(states(), [["worker:2", "gone"]]);
  // what a release before this one wrote, while its processes still run
  mkdirSync(heartbeatDir(root), { recursive: true });
  for (const [id, pid] of [["old:1", process.pid], ["old:2", 0x7fff_fffe]] as const) writeFileSync(join(heartbeatDir(root), `${id.replace(":", "_")}.json`), JSON.stringify(beat({ id, pid, beatAt: new Date().toISOString() })));
  assert.deepEqual(states(), [["old:1", "alive"], ["old:2", "gone"], ["worker:2", "gone"]]);
  cleanup();
});

test("the second process of one name takes over when the first one ends", () => {
  const { root, cleanup } = fresh();
  const first = new Liveness(root, "console", "console");
  const second = new Liveness(root, "console", "console");
  first.stop();
  assert.deepEqual(copiesOf(root), []);
  second.beat(1);
  assert.equal(copiesOf(root)[0]!.state, "alive");
  second.stop();
  cleanup();
});

test("pidAlive says yes about this very process and no about a pid that cannot exist", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0x7fff_fffe), false);
});

test("no heartbeat directory is an answer, not a crash", () => {
  const { root, cleanup } = fresh();
  assert.deepEqual(readHeartbeats(root), []);
  assert.equal(existsSync(join(root, "out", "heartbeat")), false);
  cleanup();
});

test("a copy in the middle of a long model call is busy, not hung — until the limit", () => {
  const { root, cleanup } = fresh();
  let t = 1_000_000;
  const l = new Liveness(root, "worker:1", "cell", 15_000, () => t);
  const state = () => judgeCopies(readHeartbeats(root), t, () => true)[0]!.state;
  l.busy();
  t += 180_000;
  assert.equal(state(), "alive", "three minutes is one model call");
  t += BUSY_LIMIT_MS;
  assert.equal(state(), "silent", "but not for ever");
  l.beat(0);
  t += 60_000;
  assert.equal(state(), "silent", "and once the message is done the ordinary promise is back");
  l.stop();
  cleanup();
});
