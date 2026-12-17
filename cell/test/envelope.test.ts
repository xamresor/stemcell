import test from "node:test";
import assert from "node:assert/strict";
import {
  CONTRACT_VERSION,
  contractVersionOf,
  evidenceOf,
  idemOf,
  isOurs,
  makeEnvelope,
  outcomeOf,
  payloadOf,
  settle,
  sourceOf,
  traceOf,
  typeOf,
  validateEnvelope,
} from "../src/envelope.js";

const base = { type: "task.brief.tick", payload: { date: "2026-08-01" }, source: "pulse", idempotencyKey: "brief:2026-08-01" };

test("a made envelope is a valid A2A task", () => {
  assert.deepEqual(validateEnvelope(makeEnvelope(base)), []);
});

test("the accessors are the only way in, and they round-trip", () => {
  const e = makeEnvelope({ ...base, trace: "trace-1" });
  assert.equal(typeOf(e), "task.brief.tick");
  assert.deepEqual(payloadOf(e), { date: "2026-08-01" });
  assert.equal(sourceOf(e), "pulse");
  assert.equal(idemOf(e), "brief:2026-08-01");
  assert.equal(traceOf(e), "trace-1");
});

test("every envelope pins OUR contract version — a stored row must survive their spec changing", () => {
  assert.equal(contractVersionOf(makeEnvelope(base)), CONTRACT_VERSION);
});

test("a fresh envelope has no outcome: submitted is not a verdict", () => {
  assert.equal(outcomeOf(makeEnvelope(base)), undefined);
  assert.equal(makeEnvelope(base).status.state, "TASK_STATE_SUBMITTED");
});

test("needs_human IS input-required — the same idea, not an approximation", () => {
  const e = settle(makeEnvelope(base), "needs_human");
  assert.equal(e.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.equal(outcomeOf(e), "needs_human");
});

test("all three outcomes survive the trip through A2A states", () => {
  for (const outcome of ["ok", "failed", "needs_human"] as const) {
    assert.equal(outcomeOf(settle(makeEnvelope(base), outcome)), outcome);
  }
});

test("settling does not edit what was already written", () => {
  const before = makeEnvelope(base);
  const snapshot = JSON.stringify(before);
  settle(before, "ok", { result: { file: "/tmp/x.md" } });
  assert.equal(JSON.stringify(before), snapshot);
});

test("evidence survives the round trip, kind and label included", () => {
  const e = settle(makeEnvelope(base), "ok", { evidence: [{ kind: "file", ref: "/out/brief.md", label: "the brief" }] });
  assert.deepEqual(evidenceOf(e), [{ kind: "file", ref: "/out/brief.md", label: "the brief" }]);
  assert.deepEqual(validateEnvelope(e), []);
});

test("evidence added at settle keeps its own index — the second one does not overwrite the first", () => {
  const first = settle(makeEnvelope(base), "ok", { evidence: [{ kind: "file", ref: "/a" }] });
  const second = settle(first, "ok", { evidence: [{ kind: "file", ref: "/b" }] });
  assert.deepEqual(
    evidenceOf(second).map((e) => e.ref),
    ["/a", "/b"],
  );
});

// R3 — the rule the whole design rests on. An envelope cannot name a recipient, because the moment
// one can, routing stops being produces[] ∩ consumes[] and something has to know the whole diagram.
test("an envelope cannot name a recipient", () => {
  const rogue = { ...makeEnvelope(base), to: "day-brief" };
  assert.notDeepEqual(validateEnvelope(rogue), [], "the schema must refuse an addressed envelope");
});

test("a routing type is lowercase and dotted — a free-form string is a typo waiting to route nowhere", () => {
  assert.notDeepEqual(validateEnvelope(makeEnvelope({ ...base, type: "Task Brief Tick" })), []);
});

test("a stranger's task is not ours, and is not coerced into being ours", () => {
  assert.equal(isOurs({ metadata: { "some.other.agent": "hello" } }), false);
  assert.equal(isOurs({}), false);
  assert.equal(isOurs(makeEnvelope(base)), true);
});

test("time is injected, never ambient — two envelopes made at the same instant say so", () => {
  const at = () => Date.parse("2026-08-01T06:00:00.000Z");
  assert.equal(makeEnvelope({ ...base, now: at }).status.timestamp, "2026-08-01T06:00:00.000Z");
});
