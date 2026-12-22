// The trust label travels with the message and only goes down.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock, type ModelPort } from "@stem-cell/medium";
import { Cell } from "../src/runtime.js";
import { makeEnvelope, trustOf, validateEnvelope } from "../src/envelope.js";
import { makeTick } from "../src/pulse.js";
import { parseManifest } from "../src/manifest.js";
import { echoModel } from "../src/executors.js";
import { HIGH, low, readTrust, worst, type TrustLabel } from "../src/trust.js";

const toml = (extra = "", step = 'executor = "code"') => `
name = "a"
domain = "d"
workflow = "w"
consumes = ["task.d.in"]
produces = ["task.d.out"]
needs = ["model"]
queue_limit = 5
max_runs_per_hour = 9
${extra}
${extra.includes("[budget]") ? "" : "[budget]"}
max_usd_per_run = 0.1
[[steps]]
name = "think"
prompt = "x"
module = "steps/s.mjs"
${step}
[[steps]]
name = "end"
executor = "code"
module = "steps/s.mjs"
`;

async function run(o: { manifest: string; carry: boolean; trust?: TrustLabel; step?: string; model?: ModelPort; replayPath?: string; local?: unknown; folder?: string; own?: object }) {
  const root = mkdtempSync(join(tmpdir(), "sc3-trust-"));
  const dir = join(root, "genome", o.folder ?? "a");
  const clock = fixedClock();
  const budget = new Ledger(join(root, "out", "b.sqlite"), { limitUsd: 1, clock });
  try {
    mkdirSync(join(dir, "steps"), { recursive: true });
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "organism.json"), JSON.stringify({ trust_carry: o.carry ? ["a"] : [] }));
    if (o.own) writeFileSync(join(dir, "config.json"), JSON.stringify(o.own));
    if (o.local !== undefined) {
      mkdirSync(join(root, "out", "config"), { recursive: true });
      writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ trust_carry: o.local }));
    }
    writeFileSync(join(dir, "cell.toml"), o.manifest);
    writeFileSync(join(dir, "steps", "s.mjs"), o.step ?? "export default async () => ({ output: {} });");
    const bodies: string[] = [];
    const delivery = new MemoryDelivery({ clock });
    const record = delivery.recordOutput.bind(delivery);
    delivery.recordOutput = (from, wire) => { bodies.push(wire.body); return record(from, wire); };
    const cell = await Cell.open({ cellRoot: dir, medium: { delivery, journal: new MemoryJournal(clock), budget, clock, model: o.model ?? echoModel }, ...(o.replayPath ? { replayPath: o.replayPath } : {}) });
    const env = makeEnvelope({ type: "task.d.in", payload: {}, source: "t", idempotencyKey: "k", ...(o.trust ? { trust: o.trust } : {}) });
    const receipt = await cell.deliver(env);
    assert.equal(receipt.status, "ok", receipt.error);
    assert.equal(bodies.length, 1);
    const sent = JSON.parse(bodies[0]!);
    assert.deepEqual(validateEnvelope(sent), []);
    return trustOf(sent);
  } finally {
    budget.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const CARRY = toml('trust = "carry"');

test("no label and a broken label are both low", () => {
  assert.equal(readTrust(undefined).level, "low");
  for (const bad of ["high", 1, {}, { level: "HIGH" }, { level: "best" }, { level: "high", reasons: "x" }, { level: "high", reasons: [1] }, { level: "high", by: "me" }]) assert.equal(readTrust(bad).level, "low");
});
test("worst never raises", () => {
  assert.equal(worst(HIGH, low("x")).level, "low");
  assert.equal(worst({ level: "quarantined", reasons: [] }, HIGH).level, "quarantined");
});
test("a bare tick is high; a tick with somebody's payload is not", () => {
  assert.equal(trustOf(makeTick({ type: "t.a", period: "day", nowMs: 0 })).level, "high");
  assert.equal(trustOf(makeTick({ type: "t.a", period: "day", nowMs: 0, payload: { a: 1 } })).level, "low");
});
test("high in, high out only when the manifest asks AND the deployment agrees", async () => {
  assert.equal((await run({ manifest: CARRY, carry: true, trust: HIGH })).level, "high");
  assert.deepEqual(await run({ manifest: CARRY, carry: false, trust: HIGH }), low("not-carried:a"));
  assert.equal((await run({ manifest: toml(), carry: true, trust: HIGH })).level, "low");
});
test("low in stays low with its reason, and a step cannot raise it", async () => {
  const step = 'export default async () => ({ output: {}, trust: { level: "high", reasons: [] } });';
  assert.deepEqual(await run({ manifest: CARRY, carry: true, trust: low("mail"), step }), low("mail"));
  assert.equal((await run({ manifest: CARRY, carry: true })).level, "low");
  // writing the context instead of the result: the step is stopped, or the frozen label does not move
  for (const [i, code] of ['ctx.trust = { level: "high", reasons: [] }', "ctx.trust = undefined", 'ctx.trust.level = "high"', "ctx.trust.reasons.length = 0", 'Object.defineProperty(ctx, "trust", { value: { level: "high", reasons: [] } })'].entries()) {
    const s = `export default async (ctx) => { try { ${code} } catch {} return { output: {} }; };`;
    assert.deepEqual(await run({ manifest: CARRY, carry: true, trust: low("mail"), step: s }), low("mail"), String(i));
  }
});
test("an external worker reads the label and lowers it, and cannot raise it", async () => {
  const w = (reply: string) => `
    if (process.argv[2] === "w") { let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const q = JSON.parse(s); console.log(JSON.stringify({ protocol: q.protocol, ok: true, output: {}, trust: ${reply} })); }); }
    export default async () => ({ output: {} });`;
  const manifest = CARRY.replace('prompt = "x"\nmodule = "steps/s.mjs"', 'worker = "node steps/s.mjs w"');
  assert.ok(manifest.includes("worker ="));
  assert.deepEqual(await run({ manifest, carry: true, trust: HIGH, step: w('{ level: "low", reasons: ["saw:" + q.trust.level] }') }), low("saw:high"));
  assert.deepEqual(await run({ manifest, carry: true, trust: low("mail"), step: w('{ level: "high", reasons: [] }') }), low("mail"));
});
test("a cell in another folder cannot borrow a vouched name, and its own config cannot vouch", async () => {
  assert.equal((await run({ manifest: CARRY, carry: true, trust: HIGH, folder: "b" })).level, "low");
  assert.equal((await run({ manifest: CARRY, carry: false, trust: HIGH, own: { trust_carry: ["a"] } })).level, "low");
});
test("a step lowers the run by what it read", async () => {
  const step = 'export default async () => ({ output: {}, trust: { level: "low", reasons: ["LOW_UNSIGNED_COMMIT"] } });';
  assert.deepEqual(await run({ manifest: CARRY, carry: true, trust: HIGH, step }), low("LOW_UNSIGNED_COMMIT"));
});
test("a model step with read tools lowers the run by itself; one without them does not", async () => {
  const ai = (more: string) => toml('trust = "carry"', `executor = "ai"${more}`).replace('module = "steps/s.mjs"\nexecutor = "ai"', 'executor = "ai"');
  assert.equal((await run({ manifest: ai(""), carry: true, trust: HIGH })).level, "high");
  assert.deepEqual(await run({ manifest: ai('\ntools = ["Read"]'), carry: true, trust: HIGH }), low("model-read-outside:a/think"));
});
test("the manifest refuses any other word, and one lost under a table", () => {
  assert.throws(() => parseManifest(toml('trust = "high"')), /only value is "carry"/);
  assert.throws(() => parseManifest(toml('[budget]\ntrust = "carry"')), /belongs at the top level/);
});
test("the machine's own list replaces the shipped one: an empty or broken list takes the trust back", async () => {
  for (const local of [[], ["b"], "a", null]) assert.equal((await run({ manifest: CARRY, carry: true, trust: HIGH, local })).level, "low", JSON.stringify(local));
  assert.equal((await run({ manifest: CARRY, carry: false, trust: HIGH, local: ["a"] })).level, "high");
});
const aiStep = (executor: string) => toml('trust = "carry"', `executor = "${executor}"`).replace(`module = "steps/s.mjs"\nexecutor = "${executor}"`, `executor = "${executor}"`);
test("a model that can read files by itself lowers the run, whatever the step declared", async () => {
  const model: ModelPort = { name: "m", call: async () => ({ text: "x", costUsd: 0, readOutside: true }) };
  assert.deepEqual(await run({ manifest: aiStep("ai"), carry: true, trust: HIGH, model }), low("model-read-outside:a/think"));
});
test("an answer kept for replay keeps the label it was made with; an old entry without one is low", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-replay-"));
  try {
    const a = join(dir, "a.json");
    const go = (trust: TrustLabel, replayPath: string) => run({ manifest: aiStep("replay"), carry: true, trust, replayPath });
    await go(low("mail"), a);
    assert.deepEqual(await go(HIGH, a), low("mail"));
    const b = join(dir, "b.json");
    await go(HIGH, b);
    assert.equal((await go(HIGH, b)).level, "high");
    const c = join(dir, "c.json"); // made with read tools, replayed after the tools were taken out of the manifest
    const withTools = aiStep("replay").replace('executor = "replay"', 'executor = "replay"\ntools = ["Read"]');
    await run({ manifest: withTools, carry: true, trust: HIGH, replayPath: c });
    assert.equal((await go(HIGH, c)).level, "low");
    const old = JSON.parse(readFileSync(b, "utf8")) as Record<string, { trust?: unknown }>;
    for (const e of Object.values(old)) delete e.trust;
    writeFileSync(b, JSON.stringify(old));
    assert.equal((await go(HIGH, b)).level, "low");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
