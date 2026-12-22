// Liveness — and specifically the distinction the whole thing exists for: a copy that is GONE and a copy
// that is SILENT are not the same problem and must not get the same treatment.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY_LIMIT_MS, Liveness, MISSED_BEATS, judgeCopies, pidAlive, readHeartbeats, type Heartbeat } from "../src/liveness.js";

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

test("a copy whose pid is gone is GONE, however recent its last beat", () => {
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

test("the door and the console get their own units named, and a pump gets none", () => {
  const [d, c, p] = judgeCopies([beat({ id: "door", role: "door" }), beat({ id: "console", role: "console" }), beat({ id: "pump", role: "pump" })], NOW, () => true);
  assert.equal(d!.unit, "stem-cell-door");
  assert.equal(c!.unit, "stem-cell-console");
  assert.equal(p!.unit, undefined, "the pump is a shell loop, and there is no per-copy unit to restart");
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
