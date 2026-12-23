// The telemetry of a whole machine: the door tells it by itself, the command tells it by hand, and no worker sees the key.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { collect } from "@stem-cell/medium";

const ROOT = resolve(import.meta.dirname, "..", "..");
const KEY = "k-123456789";

/** An instance with one worker of its own that writes down what it sees in its environment. */
function machine(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "tele-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const own = join(dir, "genome", "looker");
  mkdirSync(join(own, "steps"), { recursive: true });
  writeFileSync(join(own, "config.json"), "{}");
  writeFileSync(join(own, "cell.toml"), 'name = "looker"\ndomain = "demo"\nworkflow = "look"\nconsumes = ["task.demo.asked"]\nproduces = []\nqueue_limit = 5\nmax_runs_per_hour = 50\nneeds = ["delivery", "journal", "clock"]\n\n[[steps]]\nname = "look"\nexecutor = "code"\nmodule = "steps/look.mjs"\n');
  writeFileSync(join(own, "steps", "look.mjs"), `import { writeFileSync } from "node:fs";\nexport default (ctx) => { writeFileSync(ctx.paths.instanceRoot + "/seen.txt", JSON.stringify(process.env)); return { output: 1 }; };`);
  return dir;
}

async function collector(t: { after(fn: () => void): void }) {
  const got: { path: string; key: unknown; text: string }[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      got.push({ path: req.url!, key: req.headers["api-key"], text });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got };
}

const start = (dir: string, args: string[], env: Record<string, string>) => {
  const { NODE_TEST_CONTEXT: _c, ...rest } = process.env;
  return spawn(join(ROOT, "node_modules", ".bin", "tsx"), [join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env: { ...rest, ...env, STEM_CELL_INSTANCE: dir } });
};
const cli = async (dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> => {
  const r = await collect(start(dir, args, env), { label: "stem-cell", timeoutMs: 60_000 });
  return { code: r.code, out: `${r.stdout}${r.stderr}` };
};

test("the command says that it is off and how to switch it on, sends by hand, and a worker does not see the key", async (t) => {
  const dir = machine(t);
  const c = await collector(t);
  const on = { OTEL_EXPORTER_OTLP_ENDPOINT: c.url, OTEL_EXPORTER_OTLP_HEADERS: `api-key=${KEY}` };
  assert.match((await cli(dir, ["telemetry"])).out, /off\..*OTEL_EXPORTER_OTLP_ENDPOINT/s);
  assert.equal((await cli(dir, ["run", "looker"], on)).code, 0);
  assert.ok(!readFileSync(join(dir, "seen.txt"), "utf8").includes(KEY));
  const sent = await cli(dir, ["telemetry", "send"], on);
  assert.match(sent.out, /1 run\(s\) told to 127\.0\.0\.1/);
  assert.deepEqual(c.got.map((g) => [g.path, g.key]), [["/v1/traces", KEY], ["/v1/metrics", KEY]]);
  assert.match(c.got[0]!.text, /invoke_agent looker/);
  assert.match((await cli(dir, ["telemetry"], on)).out, /every run and its steps.*last taken/s);
  assert.match((await cli(dir, ["telemetry", "send", "--since", "1d"], on)).out, /1 run\(s\) told/);
  const wrong = await cli(dir, ["telemetry"], { ...on, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example.com:4318" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /https/);
  assert.ok(!wrong.out.includes(KEY));
});

test("the console tells what ends while it is open, and not what was there before", async (t) => {
  const dir = machine(t);
  const c = await collector(t);
  await cli(dir, ["run", "looker", "--key", "before"]);
  const window = start(dir, ["console", "--port", "0", "--no-snapshot"], { OTEL_EXPORTER_OTLP_ENDPOINT: c.url });
  const ended = new Promise((done) => window.once("exit", done));
  await new Promise<void>((open) => window.stdout.on("data", (d: Buffer) => { if (d.includes("telemetry goes to")) open(); }));
  await cli(dir, ["run", "looker", "--key", "while"]);
  window.kill("SIGTERM");
  await ended;
  const spans = c.got.filter((g) => g.path === "/v1/traces").map((g) => g.text.match(/invoke_agent looker/g)?.length);
  assert.deepEqual(spans, [1]);
});
