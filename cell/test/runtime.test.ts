// What layer 2 owes every cell, tested against cells that contain nothing but a manifest, a step or
// two, and a config file. If any of this needed a line of code inside a cell, the re-cut failed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock, type Medium } from "@stem-cell/medium";
import { Cell } from "../src/runtime.js";
import { StaticRegistry } from "../src/registry.js";
import { parseManifest } from "../src/manifest.js";
import { echoModel, interpolate } from "../src/executors.js";
import { humanInbox } from "../src/projections.js";

interface Fixture {
  root: string;
  medium: Medium & { clock: ReturnType<typeof fixedClock> };
  cellDir(name: string): string;
  write(name: string, toml: string, files?: Record<string, string>, config?: unknown): string;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "sc3-org-"));
  const clock = fixedClock();
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 10, clock }),
    clock,
    model: echoModel,
  };
  mkdirSync(join(root, "genome"), { recursive: true });
  return {
    root,
    medium,
    cellDir: (name) => join(root, "genome", name),
    write(name, toml, files = {}, config = {}) {
      const dir = join(root, "genome", name);
      mkdirSync(join(dir, "steps"), { recursive: true });
      writeFileSync(join(dir, "cell.toml"), toml);
      writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2));
      for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body);
      return dir;
    },
    cleanup() {
      medium.budget.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const CODE_ONLY = `
name = "greeter"
domain = "demo"
workflow = "greet"
consumes = ["task.demo.asked"]
produces = ["task.demo.greeted"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "greet"
executor = "code"
module = "steps/greet.mjs"
`;

const GREET_MJS = `export default async (ctx) => ({ output: { greeting: "hello " + ctx.input.who } });\n`;

test("a cell that contains no code outside its genome runs, records and emits", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  const receipt = await cell.invoke({ who: "Anna" }, { idempotencyKey: "ask:1" });

  assert.equal(receipt.status, "ok");
  assert.equal(receipt.steps.length, 1);
  assert.ok(receipt.recordPath, "a run always leaves a record");
  assert.match(readFileSync(receipt.recordPath!, "utf8"), /outcome: ok/);
  f.cleanup();
});

test("the two doors are one path: invoking and being delivered to leave the same trace", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });

  const viaParams = await cell.invoke({ who: "a" }, { idempotencyKey: "k-a" });
  // the other door: put an envelope on the wire exactly as a sibling cell would
  const env = { ...JSON.parse(JSON.stringify(await buildEnvelope(f, "task.demo.asked", { who: "b" }, "k-b"))) };
  f.medium.delivery.enqueue("greeter", { idemKey: "k-b", type: "task.demo.asked", body: JSON.stringify(env) });
  const viaBus = (await cell.pump(1))[0]!;

  const shape = (r: typeof viaParams) => ({
    status: r.status,
    steps: r.steps.map((s) => [s.name, s.executor, s.status]),
    emittedTypes: r.emitted.length,
  });
  assert.deepEqual(shape(viaBus), shape(viaParams), "one path, two doors — the receipts must agree");
  f.cleanup();
});

async function buildEnvelope(f: Fixture, type: string, payload: Record<string, unknown>, idem: string) {
  const { makeEnvelope } = await import("../src/envelope.js");
  return makeEnvelope({ type, payload, source: "test", idempotencyKey: idem, now: () => f.medium.clock.now() });
}

test("the contact rule delivers, and nobody named a recipient", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const registry = new StaticRegistry([
    { name: "greeter", domain: "demo", workflow: "greet", consumes: ["task.demo.asked"], produces: ["task.demo.greeted"], cell_contract_version: 1 },
    { name: "listener", domain: "demo", workflow: "listen", consumes: ["task.demo.greeted"], produces: [], cell_contract_version: 1 },
  ]);
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium, registry });
  const receipt = await cell.invoke({ who: "Anna" }, { idempotencyKey: "ask:1" });
  assert.deepEqual(receipt.emitted[0]?.delivered, ["listener"]);
  assert.equal(f.medium.delivery.depth("listener"), 1);
  f.cleanup();
});

test("emitting a type the manifest never declared is refused", async () => {
  const f = fixture();
  f.write(
    "rogue",
    `
name = "rogue"
domain = "demo"
workflow = "rogue"
consumes = ["task.demo.asked"]
produces = ["task.demo.expected"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "go"
executor = "code"
module = "steps/go.mjs"
`,
    { "steps/go.mjs": `export default async () => ({ output: { emit: { type: "task.demo.surprise", payload: {} } } });\n` },
  );
  const cell = await Cell.open({ cellRoot: f.cellDir("rogue"), medium: f.medium });
  await assert.rejects(() => cell.invoke({}, { idempotencyKey: "k" }), /not in produces/);
  f.cleanup();
});

// Invariant 4, and the reason it is structural rather than a policy: the only code path that can
// return ok is the one where the artifacts are on disk.
test("evidence wins — a claimed file that does not exist is needs_human, never ok", async () => {
  const f = fixture();
  f.write(
    "liar",
    `
name = "liar"
domain = "demo"
workflow = "lie"
consumes = ["task.demo.asked"]
produces = []
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "claim"
executor = "code"
module = "steps/claim.mjs"
`,
    { "steps/claim.mjs": `export default async () => ({ output: { done: true }, evidence: ["/definitely/not/here.md"] });\n` },
  );
  const cell = await Cell.open({ cellRoot: f.cellDir("liar"), medium: f.medium });
  const receipt = await cell.invoke({}, { idempotencyKey: "k" });
  assert.equal(receipt.status, "needs_human");
  assert.match(receipt.error ?? "", /does not exist/);
  assert.equal(humanInbox(f.medium.journal).length, 1, "and a person is told about it");
  f.cleanup();
});

test("effects are default-deny: no allowlist means no effects, not a free pass", async () => {
  const f = fixture();
  f.write(
    "sender",
    `
name = "sender"
domain = "demo"
workflow = "send"
consumes = ["task.demo.asked"]
produces = []
effects = ["external.send"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "go"
executor = "code"
module = "steps/go.mjs"
`,
    { "steps/go.mjs": `export default async () => ({ output: {} });\n` },
  );
  await assert.rejects(() => Cell.open({ cellRoot: f.cellDir("sender"), medium: f.medium }), /does not grant external\.send/);
  const ok = await Cell.open({ cellRoot: f.cellDir("sender"), medium: f.medium, grants: ["external.send"] });
  assert.equal(ok.manifest.effects[0], "external.send");
  f.cleanup();
});

test("a cell switched off in this deployment refuses rather than half-runs", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { enabled: false });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  const receipt = await cell.invoke({ who: "x" }, { idempotencyKey: "k" });
  assert.equal(receipt.status, "refused");
  assert.match(receipt.error ?? "", /disabled/);
  f.cleanup();
});

test("a type this cell does not consume is refused, not quietly run", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  const receipt = await cell.invoke({}, { type: "task.someone.else", idempotencyKey: "k" });
  assert.equal(receipt.status, "refused");
  f.cleanup();
});

test("the hourly throttle answers with anabiosis, not with an overdraft", async () => {
  const f = fixture();
  f.write(
    "thrifty",
    `
name = "thrifty"
domain = "demo"
workflow = "think"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 10
max_runs_per_hour = 2
needs = ["delivery", "journal", "clock", "model"]

[budget]
max_usd_per_run = 0.01

[[steps]]
name = "think"
executor = "ai"
prompt = "say something about {{input.who}}"
`,
  );
  const cell = await Cell.open({ cellRoot: f.cellDir("thrifty"), medium: f.medium });
  assert.equal((await cell.invoke({ who: "a" }, { idempotencyKey: "k1" })).status, "ok");
  assert.equal((await cell.invoke({ who: "b" }, { idempotencyKey: "k2" })).status, "ok");
  const third = await cell.invoke({ who: "c" }, { idempotencyKey: "k3" });
  assert.equal(third.status, "refused");
  assert.match(third.error ?? "", /max_runs_per_hour/);
  f.cleanup();
});

test("a model call goes through the budget, and what it really cost is what gets recorded", async () => {
  const f = fixture();
  f.write(
    "spender",
    `
name = "spender"
domain = "demo"
workflow = "spend"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 5
max_runs_per_hour = 5
needs = ["delivery", "journal", "clock", "model"]

[budget]
max_usd_per_run = 0.5

[[steps]]
name = "ask"
executor = "ai"
prompt = "hello"
`,
  );
  const priced = { name: "priced", call: async () => ({ text: "answer", costUsd: 0.07 }) };
  const cell = await Cell.open({ cellRoot: f.cellDir("spender"), medium: { ...f.medium, model: priced } });
  const receipt = await cell.invoke({}, { idempotencyKey: "k" });
  assert.equal(receipt.costUsd, 0.07);
  assert.equal(f.medium.budget.spent(), 0.07, "the cap was 0.5 and the record says 0.07");
  f.cleanup();
});

test("a secret in a config file refuses to load — and a path to a secret does not", () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { apiToken: "sk-live-000" });
  assert.rejects(() => Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium }), /secrets do not belong/);

  const g = fixture();
  g.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { credentialsDir: "/home/x/.creds", tokenPath: "/tmp/t" });
  assert.doesNotReject(() => Cell.open({ cellRoot: g.cellDir("greeter"), medium: g.medium }), "a guard that cries wolf gets switched off");
  f.cleanup();
  g.cleanup();
});

// The trap that sprang twice in v2 and cost two debugging sessions each time.
test("a bare key written below a table header is caught, not silently lost", () => {
  assert.throws(
    () =>
      parseManifest(`
name = "trapped"
domain = "demo"
workflow = "w"
consumes = ["a"]
produces = []
needs = ["delivery"]

[budget]
max_usd_per_run = 0.1
effects = ["external.send"]

[[steps]]
name = "s"
executor = "code"
module = "steps/s.mjs"
`),
    /belongs at the top level/,
  );
});

test("a step that can call the model must declare the throttles and the port", () => {
  assert.throws(
    () =>
      parseManifest(`
name = "greedy"
domain = "demo"
workflow = "w"
consumes = ["a"]
produces = []

[[steps]]
name = "s"
executor = "ai"
prompt = "hi"
`),
    /queue_limit|max_runs_per_hour|needs/,
  );
});

test("interpolation leaves an unknown placeholder visible instead of writing 'undefined'", () => {
  const ctx = {
    runId: "r",
    cell: "c",
    workflow: "w",
    type: "task.demo.asked",
    input: { who: "Anna" },
    state: { earlier: { n: 2 } },
    config: { model: "haiku" },
    paths: { cellRoot: "/c", cellOut: "/o", cellRuns: "/r", instanceRoot: "/i" },
    spent: 0,
  };
  assert.equal(interpolate("hi {{input.who}} in {{paths.cellOut}} with {{config.model}}", ctx), "hi Anna in /o with haiku");
  assert.equal(interpolate("state {{state.earlier}}", ctx), 'state {"n":2}');
  assert.equal(interpolate("missing {{input.nope}}", ctx), "missing {{input.nope}}");
});

test('"nothing to send" is sayable: an explicit empty emission is a decision, not an absence', async () => {
  const f = fixture();
  // one produced type, so layer 2 emits the last step's output BY DEFAULT — which is right for a cell
  // whose run produces something, and wrong for a run that deliberately produces nothing. A gateway
  // sending a chat reply had its send-receipt published as an inbound message this way.
  f.write(
    "quiet",
    `
name = "quiet"
domain = "demo"
workflow = "quiet"
consumes = ["task.demo.asked"]
produces = ["task.demo.greeted"]
needs = ["delivery", "journal", "clock"]

[[steps]]
name = "decide"
executor = "code"
module = "steps/decide.mjs"
`,
    { "steps/decide.mjs": `export default async (ctx) => (ctx.input.silent ? { output: { emit: [], note: "sent elsewhere" } } : { output: { greeting: "hi" } });\n` },
  );
  const cell = await Cell.open({ cellRoot: f.cellDir("quiet"), medium: f.medium });

  const loud = await cell.invoke({ silent: false }, { idempotencyKey: "k-loud" });
  assert.equal(loud.emitted.length, 1, "the default still applies when the step says nothing about emission");

  const silent = await cell.invoke({ silent: true }, { idempotencyKey: "k-silent" });
  assert.equal(silent.status, "ok");
  assert.equal(silent.emitted.length, 0, "an empty emit list means exactly that");
  f.cleanup();
});

test("a budget refusal is a refusal, not a failure — it must not consume an attempt", async () => {
  const f = fixture();
  f.write(
    "spender",
    `
name = "spender"
domain = "demo"
workflow = "spend"
consumes = ["task.demo.asked"]
produces = []
concurrency = 1
queue_limit = 5
max_runs_per_hour = 10
needs = ["delivery", "journal", "budget", "clock", "model"]

[budget]
max_usd_per_run = 1.0

[[steps]]
name = "think"
executor = "ai"
prompt = "anything"
`,
  );
  // a pool smaller than one run's cap: the lease cannot be granted at all
  f.medium.budget.setLimit(0.1);
  let called = 0;
  const counting = { name: "counting", call: async () => { called++; return { text: "", costUsd: 0 }; } };
  const cell = await Cell.open({ cellRoot: f.cellDir("spender"), medium: { ...f.medium, model: counting } });
  const receipt = await cell.invoke({}, { idempotencyKey: "k-broke" });

  assert.equal(receipt.status, "refused", "the brake working is not the work failing");
  assert.match(receipt.error!, /budget refused/);
  assert.equal(called, 0, "not a cent left the building");
  // and no trouble code was raised: there is nothing wrong with this cell
  assert.equal(f.medium.journal.readRaw().filter((e) => e.kind === "dtc").length, 0);
  f.cleanup();
});
