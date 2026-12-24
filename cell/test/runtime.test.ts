// What layer 2 owes every cell, tested against cells that contain nothing but a manifest, a step or
// two, and a config file. If any of this needed a line of code inside a cell, the re-cut failed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock, realClock, type Medium } from "@stem-cell/medium";
import { Cell } from "../src/runtime.js";
import { makeEnvelope } from "../src/envelope.js";
import { StaticRegistry } from "../src/registry.js";
import { parseManifest } from "../src/manifest.js";
import { echoModel, interpolate } from "../src/executors.js";
import { makeTick } from "../src/pulse.js";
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
  const receipt = await cell.invoke({}, { idempotencyKey: "k" });
  assert.equal(receipt.status, "failed");
  assert.match(receipt.error ?? "", /not in produces/);
  assert.deepEqual(receipt.emitted, []);
  assert.equal(f.medium.delivery.depth("rogue"), 1, "still owed: a mistake in a step must not lose the message");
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
  const refused = "Error: sender waits for your yes: it wants to send letters and messages to other people (external.send). Say yes with: stem-cell on sender";
  await assert.rejects(() => Cell.open({ cellRoot: f.cellDir("sender"), medium: f.medium }), (e) => String(e) === refused);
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

test("a secret in a config file refuses to load — and a path to a secret does not", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { apiToken: "sk-live-000" });
  await assert.rejects(() => Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium }), /secrets do not belong/);

  const g = fixture();
  g.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { credentialsDir: "/home/x/.creds", tokenPath: "/tmp/t" });
  await assert.doesNotReject(() => Cell.open({ cellRoot: g.cellDir("greeter"), medium: g.medium }), "a guard that cries wolf gets switched off");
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

test("a limit nobody counts is refused, and so is the name the journal keeps for the model", () => {
  const manifest = (name: string, budget: string): string => `
name = "${name}"
domain = "demo"
workflow = "w"
consumes = ["a"]
produces = []
needs = ["delivery", "budget"]

[budget]
${budget}

[[steps]]
name = "s"
executor = "code"
module = "steps/s.mjs"
`;
  assert.doesNotThrow(() => parseManifest(manifest("spender", "max_usd_per_run = 1")));
  assert.throws(() => parseManifest(manifest("spender", "max_usd_per_hour = 1")), /max_usd_per_hour/);
  assert.throws(() => parseManifest(manifest("model", "max_usd_per_run = 1")), /"model" is taken/);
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
  assert.equal(interpolate("from {{input.nope?}}, {{input.who?}}", ctx), "from , Anna", "a question mark says that it may be missing");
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

const LIMITED = CODE_ONLY.replace("needs =", "max_runs_per_hour = 1\nqueue_limit = 50\nneeds =");
const asked = (f: Fixture, key: string, payload: Record<string, unknown> = {}) =>
  makeEnvelope({ type: "task.demo.asked", payload, source: "test", idempotencyKey: key, now: () => f.medium.clock.now() });

// Found 2026-12-22: a refused message was left claimed, each expired lease counted as an attempt, and after
// ten minutes under the hourly limit the work was among the dead letters.
test("work over the hourly limit waits its turn and is done later — it never becomes a dead letter", async () => {
  const f = fixture();
  f.write("greeter", LIMITED, { "steps/greet.mjs": GREET_MJS });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  for (const k of ["a", "b", "c"]) assert.equal(cell.offer(asked(f, k)).accepted, true);

  const done: string[] = [];
  for (let minute = 0; minute < 200; minute++) {
    for (const r of await cell.pump(10)) if (r.status === "ok") done.push(r.runId);
    f.medium.clock.advance(60_000);
  }
  assert.deepEqual([...done].sort(), ["a", "b", "c"]);
  assert.equal(f.medium.delivery.deadCount("greeter"), 0);
  f.cleanup();
});

// Found 2026-12-23: a worker that had been refused $5 went on waiting for $5 after its cap had been lowered to $3.50.
test("a cap that was lowered counts at once, also for work that waits for money already", async () => {
  const f = fixture();
  const thinker = (cap: string): string =>
    f.write("thinker", `name = "thinker"\ndomain = "demo"\nworkflow = "think"\nconsumes = ["task.demo.asked"]\nproduces = []\nneeds = ["delivery", "journal", "clock", "model", "budget"]\nmax_runs_per_hour = 100\nqueue_limit = 50\n\n[budget]\nmax_usd_per_run = ${cap}\n\n[[steps]]\nname = "look"\nexecutor = "code"\nmodule = "steps/look.mjs"\n\n[[steps]]\nname = "think"\nexecutor = "ai"\nprompt = "hello"\n`, { "steps/look.mjs": GREET_MJS });
  thinker("5.0");
  f.medium.budget.setLimit(4);
  const first = await Cell.open({ cellRoot: f.cellDir("thinker"), medium: f.medium });
  first.offer(asked(f, "a"));
  assert.match((await first.pump(1))[0]!.error!, /this call may take \$5|budget refused \$5/);
  thinker("3.5");
  f.medium.clock.advance(61_000);
  const again = await Cell.open({ cellRoot: f.cellDir("thinker"), medium: f.medium });
  assert.equal((await again.pump(1))[0]!.status, "ok");
  f.cleanup();
});

test("a cell with no money puts the message back, and does it when there is money again", async () => {
  const f = fixture();
  f.write(
    "greeter",
    LIMITED.replace("max_runs_per_hour = 1", "max_runs_per_hour = 100")
      .replace('"clock"]', '"clock", "model"]\n\n[budget]\nmax_usd_per_run = 1.0')
      .replace('executor = "code"\nmodule = "steps/greet.mjs"', 'executor = "ai"\nprompt = "hello"')
      .replace('produces = ["task.demo.greeted"]', "produces = []"),
  );
  f.medium.budget.setLimit(0.1);
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  cell.offer(asked(f, "a"));
  for (let i = 0; i < 20; i++) {
    assert.equal((await cell.pump(10))[0]?.deferred, true);
    f.medium.clock.advance(60_000);
  }
  f.medium.budget.setLimit(5);
  assert.equal((await cell.pump(10))[0]?.status, "ok");
  assert.equal(f.medium.delivery.deadCount("greeter"), 0);
  f.cleanup();
});

test("a caller gets the answer to its own message, not to the oldest one waiting", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  cell.offer(asked(f, "old", { who: "old" }));
  assert.equal((await cell.invoke({ who: "me" }, { idempotencyKey: "mine" })).runId, "mine");
  assert.equal((await cell.pump(1))[0]?.runId, "old", "the older message kept its place");
  f.cleanup();
});

test("dying between the announcement and the settling repeats the run, and nobody downstream sees it twice", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS });
  const entry = { domain: "demo", workflow: "w", cell_contract_version: 1 };
  const registry = new StaticRegistry([
    { ...entry, name: "greeter", consumes: ["task.demo.asked"], produces: ["task.demo.greeted"] },
    { ...entry, name: "reader", consumes: ["task.demo.greeted"], produces: [] },
  ]);
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium, registry });
  cell.offer(asked(f, "a"));

  const complete = f.medium.delivery.complete;
  f.medium.delivery.complete = () => {
    throw new Error("the power went out");
  };
  await assert.rejects(() => cell.pump(1), /power went out/);
  assert.equal(f.medium.delivery.depth("reader"), 1, "the result was already on its way");

  f.medium.delivery.complete = complete;
  f.medium.clock.advance(121_000);
  assert.equal((await cell.pump(1))[0]?.status, "ok");
  assert.equal(f.medium.delivery.depth("greeter"), 0);
  assert.equal(f.medium.delivery.depth("reader"), 1, "one message, not two");
  f.cleanup();
});

test("a step longer than the lease keeps its message", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, {
    "steps/greet.mjs": "export default async () => { await new Promise((r) => setTimeout(r, 400)); return { output: {} }; };\n",
  });
  const medium = { ...f.medium, clock: realClock, delivery: new MemoryDelivery({ clock: realClock, leaseMs: 150 }) };
  const one = await Cell.open({ cellRoot: f.cellDir("greeter"), medium });
  const two = await Cell.open({ cellRoot: f.cellDir("greeter"), medium });
  one.offer(asked(f, "slow"));
  const running = one.pump(1);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await two.pump(1), [], "the second copy finds nothing to take over");
  assert.equal((await running)[0]?.status, "ok");
  f.cleanup();
});

test("messages returned together with a hand-over are not sent, and the person is told so", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, {
    "steps/greet.mjs": `export default async () => ({ needsHuman: "over the limit", output: { emit: [{ type: "task.demo.greeted" }, { type: "task.demo.greeted" }] } });\n`,
  });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  const receipt = await cell.invoke({ who: "Anna" }, { idempotencyKey: "ask:unsent" });
  assert.equal(receipt.status, "needs_human");
  assert.deepEqual(receipt.emitted, []);
  assert.match(humanInbox(f.medium.journal)[0]!.note!, /over the limit — and 2 message\(s\) this step wanted to send were NOT sent/);
  f.cleanup();
});

const PAYING = `
name = "payer"
domain = "demo"
workflow = "pay"
consumes = ["task.demo.asked"]
produces = []
concurrency = 1
queue_limit = 5
max_runs_per_hour = 100
needs = ["delivery", "journal", "budget", "clock", "model"]

[budget]
max_usd_per_run = 1.0

[[steps]]
name = "prepare"
executor = "code"
module = "steps/prepare.mjs"

[[steps]]
name = "think"
executor = "ai"
prompt = "anything"
`;
const lines = (f: Fixture, step: string) => f.medium.journal.read({ cell: "payer", step });

test("without money the steps before the paid one run once, a person is told once, and the question closes itself", async () => {
  const f = fixture();
  f.write("payer", PAYING, { "steps/prepare.mjs": "export default async () => ({ output: { ready: true } });" });
  f.medium.budget.setLimit(0.1);
  const cell = await Cell.open({ cellRoot: f.cellDir("payer"), medium: f.medium });
  cell.offer(asked(f, "a"));
  cell.offer(asked(f, "b"));
  for (let minute = 0; minute < 120; minute++) {
    await cell.pump(10);
    f.medium.clock.advance(60_000);
  }
  assert.equal(lines(f, "prepare").length, 2, "once for each message; it used to be every minute");
  assert.match(humanInbox(f.medium.journal).map((i) => i.note).join("|"), /^budget refused[^|]*waits in the queue[^|]*$/);

  f.medium.budget.setLimit(5);
  assert.deepEqual((await cell.pump(10)).map((r) => r.status), ["ok", "ok"]);
  assert.deepEqual(humanInbox(f.medium.journal), []);
  f.cleanup();
});

test("a redraw is never kept for later: failed or refused, the page can be drawn again at once", async () => {
  const f = fixture();
  f.write("greeter", LIMITED.replace("max_runs_per_hour = 1\nqueue_limit = 50", "max_runs_per_hour = 8\nqueue_limit = 5"), {
    "steps/greet.mjs": "export default async (ctx) => { if (ctx.input.broken) throw new Error('no data yet'); return { output: { emit: [] } }; };",
  });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  for (let i = 0; i < 7; i++) assert.equal((await cell.render({ broken: true }, `r${i}`)).status, "failed");
  assert.equal((await cell.render({}, "fixed")).status, "ok");
  const limited = await cell.render({}, "over the limit");
  assert.equal(limited.status, "refused");
  assert.equal(limited.deferred, undefined);
  assert.equal(f.medium.delivery.depth("greeter"), 0);
  f.cleanup();
});

test("every try of one message carries the same key, whatever the run is called", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": "export default async (ctx) => { (globalThis.seenKeys ??= []).push([ctx.runId, ctx.messageKey]); throw new Error('again'); };" });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  cell.offer(asked(f, "a"));
  for (let i = 0; i < 3; i++) {
    await cell.pump();
    f.medium.clock.advance(3_600_000);
  }
  assert.deepEqual((globalThis as { seenKeys?: string[][] }).seenKeys, [["a", "a"], ["a:1", "a"], ["a:2", "a"]]);
  const said = f.medium.journal.read({ cell: "greeter", step: "greet" }).map((e) => [e.runId, e.key]);
  assert.deepEqual(said, [["a", undefined], ["a:1", "a"], ["a:2", "a"]], "and the journal says it as well, for a number at the end of a name may be the message's own");
  f.cleanup();
});

test("a message that waits for money does not hold up the one behind it that needs none", async () => {
  const f = fixture();
  f.write("payer", PAYING.replace('prompt = "anything"', 'prompt = "anything"\nwhen = "state.prepare.paid > 0"'), {
    "steps/prepare.mjs": "export default async (ctx) => ({ output: { paid: ctx.input.paid ? 1 : 0 } });",
  });
  f.medium.budget.setLimit(0.1);
  const cell = await Cell.open({ cellRoot: f.cellDir("payer"), medium: f.medium });
  cell.offer(asked(f, "costly", { paid: true }));
  cell.offer(asked(f, "free"));
  const receipts = await cell.pump(1);
  assert.deepEqual(receipts.map((r) => [r.runId, r.status]), [["costly", "refused"], ["free", "ok"]]);
  f.cleanup();
});

test("a worker that is switched off does not collect a day of ticks, and real work still waits for it", async () => {
  const f = fixture();
  f.write("greeter", CODE_ONLY, { "steps/greet.mjs": GREET_MJS }, { enabled: false });
  const cell = await Cell.open({ cellRoot: f.cellDir("greeter"), medium: f.medium });
  cell.offer(asked(f, "a real question"));
  for (let minute = 0; minute < 120; minute++) {
    cell.offer(makeTick({ type: "task.demo.asked", period: "minute", nowMs: f.medium.clock.now() }));
    cell.offer(makeTick({ type: "task.demo.asked", period: "day", nowMs: f.medium.clock.now() }));
    await cell.pump(10);
    f.medium.clock.advance(60_000);
  }
  assert.ok(f.medium.delivery.depth("greeter") <= 4, `depth ${f.medium.delivery.depth("greeter")}: the question, today's tick, the last minute or two`);
  assert.ok(f.medium.delivery.depth("greeter") >= 2, "the question and the daily tick are still there");
  assert.equal(f.medium.delivery.deadCount("greeter"), 0);
  f.cleanup();
});
