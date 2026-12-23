// OpenTelemetry (2026-12-23): the journal told to a collector in the common format, and never a word of the content.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MemoryProgress } from "@stem-cell/medium";
import { StaticRegistry, type CellEntry } from "../src/registry.js";
import { runLines } from "../src/run-line.js";
import { Telemetry, telemetryConfig } from "../src/telemetry.js";
import { ai, code, model, organism, thinker, type Organism } from "./fixture.js";

type Attr = { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } };
type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; startTimeUnixNano: string; endTimeUnixNano: string; attributes: Attr[]; status: { code: number; message?: string } };
type Point = { attributes: Attr[]; asInt?: string; asDouble?: number; count?: string; sum?: number; bucketCounts?: string[]; explicitBounds?: number[]; startTimeUnixNano: string };
type Metric = { name: string; unit?: string; sum?: { dataPoints: Point[]; aggregationTemporality: number; isMonotonic: boolean }; histogram?: { dataPoints: Point[]; aggregationTemporality: number }; gauge?: { dataPoints: Point[] } };

const plain = (attrs: Attr[]): Record<string, unknown> => Object.fromEntries(attrs.map((a) => [a.key, a.value.stringValue ?? a.value.doubleValue ?? a.value.boolValue ?? Number(a.value.intValue)]));

/** Takes what an OpenTelemetry collector takes, and answers what it is told to. */
async function collector(t: { after(fn: () => unknown): void }) {
  const got: { path: string; headers: IncomingHttpHeaders; body: Record<string, never> }[] = [];
  let answer: { status: number; body?: unknown; headers?: Record<string, string> } = { status: 200, body: {} };
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      got.push({ path: req.url!, headers: req.headers, body: JSON.parse(text) as Record<string, never> });
      res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end(JSON.stringify(answer.body ?? {}));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => server.close());
  const spans = (): Span[] => got.filter((g) => g.path === "/v1/traces").flatMap((g) => (g.body as unknown as { resourceSpans: { scopeSpans: { spans: Span[] }[] }[] }).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  const metrics = (): Metric[] => (got.filter((g) => g.path === "/v1/metrics").at(-1)?.body as unknown as { resourceMetrics: { scopeMetrics: { metrics: Metric[] }[] }[] })?.resourceMetrics[0]!.scopeMetrics[0]!.metrics ?? [];
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got, spans, metrics, says: (a: typeof answer) => void (answer = a) };
}

const teller = (o: Organism, env: Record<string, string>): Telemetry =>
  new Telemetry({ config: telemetryConfig(env, "9.9.9")!, journal: o.medium.journal, clock: o.medium.clock, delivery: o.medium.delivery, budget: o.medium.budget, cells: () => ["thinker"], memoryFile: join(o.root, "out", "telemetry.json"), log: () => {} });

test("without an address it is off, and a wrong setting is said in words", () => {
  assert.equal(telemetryConfig({}, "1"), undefined);
  assert.equal(telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318", OTEL_SDK_DISABLED: "true" }, "1"), undefined);
  const c = telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318/base/", OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://m.example/x", OTEL_EXPORTER_OTLP_HEADERS: "api-key=a%20b, x-team = shop", OTEL_RESOURCE_ATTRIBUTES: "deployment.environment=home,service.name=other", OTEL_SERVICE_NAME: "cakes" }, "1.2.3")!;
  assert.equal(c.traces!.url, "http://localhost:4318/base/v1/traces");
  assert.equal(c.metrics!.url, "https://m.example/x", "an address for one kind is taken as it is");
  assert.deepEqual(c.traces!.headers, { "api-key": "a b", "x-team": "shop" });
  assert.deepEqual(c.resource, { "service.name": "cakes", "service.version": "1.2.3", "deployment.environment": "home" });
  assert.equal(telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318", OTEL_TRACES_EXPORTER: "none" }, "1")!.traces, undefined);
  assert.throws(() => telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4317", OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }, "1"), /grpc/);
  assert.throws(() => telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example.com:4318", OTEL_EXPORTER_OTLP_HEADERS: "api-key=1" }, "1"), /https/);
  assert.throws(() => telemetryConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "localhost:4318" }, "1"), /address/);
});

test("a run and its steps are one tree, the model's step in the common words for it, and no content", async (t) => {
  const c = await collector(t);
  const o = organism();
  o.write("thinker", thinker(ai("sort", "Private: {{input.text}}") + code("tidy")), { "steps/tidy.mjs": "export default () => ({ output: 1, note: 'about Anna' });" });
  const tell = teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
  const cell = await o.open("thinker", { model: model(() => { o.medium.clock.advance(1500); return { text: "secret answer", model: "maker-1", costUsd: 0.02, tokens: { input: 120, output: 30, cachedInput: 100 } }; }, { provider: "anthropic" }) });
  o.ask(cell, "letter-of-anna", { text: "I am Anna" });
  await cell.pump();
  await tell.tick();

  const [run, sort, tidy] = c.spans();
  assert.deepEqual([run!.name, run!.kind, run!.parentSpanId], ["invoke_agent thinker", 1, undefined]);
  assert.match(run!.traceId, /^[0-9a-f]{32}$/);
  assert.match(run!.spanId, /^[0-9a-f]{16}$/);
  assert.ok([sort, tidy].every((s) => s!.traceId === run!.traceId && s!.parentSpanId === run!.spanId));
  assert.deepEqual([sort!.name, sort!.kind], ["chat maker-1", 3]);
  const a = plain(sort!.attributes);
  assert.deepEqual([a["gen_ai.operation.name"], a["gen_ai.provider.name"], a["gen_ai.response.model"], a["gen_ai.usage.input_tokens"], a["gen_ai.usage.output_tokens"], a["gen_ai.usage.cache_read.input_tokens"], a["stem_cell.cost_usd"]], ["chat", "anthropic", "maker-1", 120, 30, 100, 0.02]);
  assert.equal(BigInt(sort!.endTimeUnixNano) - BigInt(sort!.startTimeUnixNano), 1_500_000_000n);
  assert.equal(plain(run!.attributes)["stem_cell.outcome"], "ok");
  assert.doesNotMatch(JSON.stringify(c.got), /Anna|anna|secret answer|Private/, "neither the prompt, the answer, the note nor the message's name");
  o.cleanup();
});

test("a tool that draws the runs finds every step inside its run and none without a length", async (t) => {
  const c = await collector(t);
  const o = organism();
  o.write("thinker", thinker(code("quick") + ai("sort", "x")), { "steps/quick.mjs": "export default () => ({ output: 1 });" });
  const cell = await o.open("thinker", { model: model(() => { o.medium.clock.advance(3); return { text: "1" }; }) });
  o.ask(cell, "one");
  await cell.pump();
  await teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url }).tick();
  const [run, ...steps] = c.spans().map((s) => ({ name: s.name, from: BigInt(s.startTimeUnixNano), to: BigInt(s.endTimeUnixNano) }));
  assert.equal(steps.length, 2);
  for (const s of steps) assert.ok(s.from < s.to && s.from >= run!.from && s.to <= run!.to, `${s.name}: ${s.from}..${s.to} in ${run!.from}..${run!.to}`);
  o.cleanup();
});

test("a tool that takes no sums is told of in words that help", async (t) => {
  const c = await collector(t);
  const o = organism();
  await ran(o, ["a"]);
  c.says({ status: 404 });
  const r = await teller(o, { OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `${c.url}/v1/metrics` }).tick();
  assert.match(r.problem!, /refuses the metrics: 404\. If it takes traces only, set OTEL_METRICS_EXPORTER=none/);
  o.cleanup();
});

test("what one worker asks of another stays one story", async (t) => {
  const c = await collector(t);
  const o = organism();
  const entry = (name: string, consumes: string[], produces: string[]): CellEntry => ({ name, domain: "demo", workflow: "w", consumes, produces, cell_contract_version: 1 });
  const registry = new StaticRegistry([entry("thinker", ["task.demo.asked"], ["task.demo.sorted"]), entry("filer", ["task.demo.sorted"], [])]);
  const plainCell = (name: string, takes: string, gives: string, steps: string): string => thinker(steps, { name }).replace('"task.demo.asked"', `"${takes}"`).replace("produces = []", `produces = [${gives}]`);
  o.write("thinker", plainCell("thinker", "task.demo.asked", '"task.demo.sorted"', code("go")), { "steps/go.mjs": "export default () => ({ output: { emit: { type: 'task.demo.sorted' } } });" });
  o.write("filer", plainCell("filer", "task.demo.sorted", "", code("file")), { "steps/file.mjs": "export default () => ({ output: 1 });" });
  const nobody = { model: model(() => ({ text: "" })) };
  const first = await o.open("thinker", nobody, { registry });
  const second = await o.open("filer", nobody, { registry });
  o.ask(first, "one");
  await first.pump();
  await second.pump();
  await teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url }).tick();
  const runs = c.spans().filter((s) => s.name.startsWith("invoke_agent"));
  assert.deepEqual(runs.map((s) => s.name), ["invoke_agent thinker", "invoke_agent filer"]);
  assert.equal(runs[1]!.traceId, runs[0]!.traceId);
  assert.equal(runs[1]!.parentSpanId, runs[0]!.spanId);
  o.cleanup();
});

/** Runs of a worker with one step of code. Another answer needs another `step`: node keeps a module it has read. */
async function ran(o: Organism, keys: string[], answer = "({ output: 1 })", step = "go"): Promise<void> {
  o.write("thinker", thinker(code(step)), { [`steps/${step}.mjs`]: `export default () => ${answer};` });
  const cell = await o.open("thinker", { model: model(() => ({ text: "" })) });
  for (const k of keys) {
    o.ask(cell, k);
    await cell.pump();
  }
}

test("each run is sent once, also after a restart, and nothing is lost while the collector is away", async (t) => {
  const c = await collector(t);
  const o = organism();
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: c.url };
  await ran(o, ["a", "b"]);
  const tell = teller(o, env);
  assert.equal((await tell.tick()).sent, 2);
  assert.equal((await tell.tick()).sent, 0);
  assert.equal((await teller(o, env).tick()).sent, 0, "another process goes on where this one stopped");

  c.says({ status: 503, headers: { "retry-after": "30" } });
  await ran(o, ["c"]);
  assert.match((await tell.tick()).problem!, /503/);
  c.says({ status: 200 });
  assert.equal((await tell.tick()).sent, 0, "it was asked to wait");
  o.medium.clock.advance(30_000);
  assert.equal((await tell.tick()).sent, 1);
  o.cleanup();
});

test("a collector that refuses is said once in the journal, and a batch it can never read does not stand in the way", async (t) => {
  const c = await collector(t);
  const o = organism();
  await ran(o, ["a"]);
  const tell = teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
  c.says({ status: 401, body: { message: "bad key" } });
  await tell.tick();
  o.medium.clock.advance(10 * 60_000);
  await tell.tick();
  const lines = (): unknown[] => o.medium.journal.read({ cell: "telemetry" }).map((e) => e.status);
  assert.deepEqual(lines(), ["needs_human"]);
  c.says({ status: 200 });
  o.medium.clock.advance(10 * 60_000);
  assert.equal((await tell.tick()).sent, 1);
  assert.deepEqual(lines(), ["needs_human", "ok"]);

  await ran(o, ["b"]);
  c.says({ status: 400, body: { message: "cannot read" } });
  assert.match((await tell.tick()).problem!, /400/);
  c.says({ status: 200 });
  await ran(o, ["c"]);
  assert.equal((await tell.tick()).sent, 1, "only the new one");
  o.cleanup();
});

test("history is not sent on the first day unless it is asked for", async (t) => {
  const c = await collector(t);
  const o = organism();
  await ran(o, ["old"]);
  o.medium.clock.advance(3_600_000);
  const tell = teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
  tell.startAt(o.medium.clock.now());
  await ran(o, ["new"]);
  assert.equal((await tell.tick()).sent, 1);
  const yesterday = o.medium.clock.now() - 24 * 3_600_000;
  tell.startAt(yesterday);
  assert.equal((await tell.tick()).sent, 0, "a place that is known is kept");
  tell.startAt(yesterday, true);
  assert.equal((await tell.tick()).sent, 2, "unless the owner wants the last days once more");
  o.cleanup();
});

test("the numbers: how long models take, what they read and cost, how runs ended, and what waits", async (t) => {
  const c = await collector(t);
  const o = organism(5);
  o.write("thinker", thinker(ai("sort")));
  let n = 0;
  const cell = await o.open("thinker", { model: model(() => {
    o.medium.clock.advance(500);
    if (++n === 3) throw new Error("no");
    return { text: "x", model: "maker-1", costUsd: 0.25, tokens: { input: 100, output: 20 } };
  }, { provider: "mistral" }) });
  for (const k of ["a", "b", "c"]) {
    o.ask(cell, k);
    await cell.pump();
  }
  const tell = teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
  await tell.tick();
  const by = Object.fromEntries(c.metrics().map((m) => [m.name, m]));
  const time = by["gen_ai.client.inference.duration"]!.histogram!;
  const good = time.dataPoints.find((p) => plain(p.attributes)["error.type"] === undefined)!;
  assert.deepEqual([time.aggregationTemporality, good.count, good.sum, good.bucketCounts!.length, good.explicitBounds!.length], [2, "2", 1, 15, 14]);
  assert.equal(good.bucketCounts![6], "2", "0.5 s lies between 0.32 and 0.64");
  assert.equal(by["gen_ai.client.inference.operation.input_tokens"]!.histogram!.dataPoints[0]!.sum, 200);
  assert.deepEqual(by["stem_cell.runs"]!.sum!.dataPoints.map((p) => [plain(p.attributes)["stem_cell.outcome"], p.asInt]), [["ok", "2"], ["failed", "1"]]);
  assert.equal(by["stem_cell.cost"]!.sum!.dataPoints[0]!.asDouble, 0.5);
  assert.equal(by["stem_cell.queue.depth"]!.gauge!.dataPoints[0]!.asInt, "1", "the failed one waits for its next try");
  assert.ok(by["stem_cell.budget.remaining"]!.gauge!.dataPoints[0]!.asDouble! < 5);

  const before = c.got.filter((g) => g.path === "/v1/metrics").length;
  await tell.tick();
  assert.equal(c.got.filter((g) => g.path === "/v1/metrics").length, before, "once a minute is enough");
  o.medium.clock.advance(60_000);
  await tell.tick();
  assert.equal(c.metrics().find((m) => m.name === "stem_cell.runs")!.sum!.dataPoints[0]!.asInt, "2", "a sum goes on, it does not start again");
  o.cleanup();
});

test("a failed run is an error, one that waits for a person is not, and the reason goes only where the owner allows it", async (t) => {
  const c = await collector(t);
  const o = organism();
  await ran(o, ["a"], "{ throw new Error('no file for Anna') }");
  await ran(o, ["b"], "({ output: 1, needsHuman: 'ask Anna' })", "hand");
  await teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url }).tick();
  const runs = c.spans().filter((s) => s.name.startsWith("invoke_agent"));
  assert.deepEqual(runs.map((s) => [s.status.code, plain(s.attributes)["error.type"], plain(s.attributes)["stem_cell.outcome"]]), [[2, "_OTHER", "failed"], [0, undefined, "needs_human"]]);
  assert.doesNotMatch(JSON.stringify(c.got), /Anna/);
  const open = await collector(t);
  const p = organism();
  await ran(p, ["a"], "{ throw new Error('no file for Anna') }");
  await teller(p, { OTEL_EXPORTER_OTLP_ENDPOINT: open.url, STEM_CELL_TELEMETRY_NOTES: "1" }).tick();
  assert.match(open.spans()[0]!.status.message!, /no file for Anna/);
  assert.equal(plain(open.spans()[0]!.attributes)["stem_cell.run"], "a");
  o.cleanup();
  p.cleanup();
});

test("the line of a finished run is no step: nothing that counts steps sees it", async () => {
  const o = organism();
  await ran(o, ["a"]);
  assert.deepEqual(o.medium.journal.read().map((e) => e.step), ["go"]);
  const [line] = runLines(o.medium.journal);
  assert.deepEqual([line!.cell, line!.runId, line!.type, line!.outcome, line!.source], ["thinker", "a", "task.demo.asked", "ok", "test"]);
  assert.equal(existsSync(join(o.root, "out", "telemetry.json")), false);
  o.cleanup();
});

test("a run that was cut and went on is told with the answer that was paid for before it was cut", async (t) => {
  const c = await collector(t);
  const o = organism();
  o.write("thinker", thinker(ai("sort") + code("hang")));
  const progress = new MemoryProgress(o.medium.clock);
  const asked = model(() => ({ text: "x", model: "maker-1", costUsd: 0.4 }));
  const open = (hang: () => unknown) => o.open("thinker", { model: asked, progress }, { loadModule: async () => async () => hang() as never });
  const first = await open(() => new Promise(() => {}));
  o.ask(first, "a");
  void first.pump();
  for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
  o.medium.clock.advance(10 * 60_000); // killed: its lease runs out
  await (await open(() => ({ output: 1 }))).pump();
  await teller(o, { OTEL_EXPORTER_OTLP_ENDPOINT: c.url }).tick();
  assert.deepEqual(c.spans().map((s) => [s.name, plain(s.attributes)["stem_cell.cost_usd"]]), [["invoke_agent thinker", undefined], ["chat maker-1", 0.4], ["hang", undefined]].map(([n, usd]) => [n, usd]));
  assert.equal(asked.calls.length, 1);
  o.cleanup();
});
