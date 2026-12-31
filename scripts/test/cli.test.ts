// The command line itself: what it refuses, and what it must not change by being asked.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ledger, Spool, SqliteJournal, collect } from "@stem-cell/medium";
import { loadDayLimit } from "../../cell/src/config.js";
import { humanInbox } from "../../cell/src/projections.js";
import { canJail } from "../../cell/src/sandbox.js";
import { instanceFlag, readArgs } from "../cli/args.js";
import { roomLeft } from "../cli/health.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

const TSX = join(ROOT, "node_modules", ".bin", "tsx");
const envFor = (instance: string, env: Record<string, string>): NodeJS.ProcessEnv => {
  const { NODE_TEST_CONTEXT: _c, STEM_CELL_BUDGET: _b, ...rest } = process.env;
  return { ...rest, ...env, STEM_CELL_INSTANCE: instance };
};

function cli(instance: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string } {
  const r = spawnSync(TSX, [join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: envFor(instance, env) });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const fresh = (): { dir: string; done: () => void } => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test("the worker's name is found wherever the options stand", () => {
  for (const argv of [["--max", "1", "crm-view"], ["crm-view", "--max", "1"], ["--max=1", "crm-view"]]) {
    const args = readArgs(argv, { max: { type: "string" } }, 1);
    assert.deepEqual([args.names, args.number("max")], [["crm-view"], 1]);
  }
});

test("an unknown option, a spare name and a number that is not one are errors", () => {
  assert.throws(() => readArgs(["--maks", "1"], { max: { type: "string" } }), /--maks/);
  assert.throws(() => readArgs(["a", "b"], {}, 1), /unexpected argument: b/);
  for (const bad of ["ten", "", "-1"]) assert.throws(() => readArgs([`--max=${bad}`], { max: { type: "string" } }).number("max"), /--max must be a number/);
});

test("--instance is read in both spellings", () => {
  assert.equal(instanceFlag(["run", "x", "--instance", "/a"]), "/a");
  assert.equal(instanceFlag(["run", "--instance=/b"]), "/b");
  assert.equal(instanceFlag(["run"]), undefined);
});

test("asking a question does not change the owner's budget", () => {
  const { dir, done } = fresh();
  cli(dir, ["inbox"], { STEM_CELL_BUDGET: "1" });
  assert.equal(cli(dir, ["codes"]).code, 0);
  const ledger = new Ledger(join(dir, "out", "budget.sqlite"));
  assert.equal(ledger.limit(), 1);
  ledger.close();
  done();
});

test("the day's limit is what the organism's config says, the machine's word over the shipped one, and null is none", () => {
  const { dir, done } = fresh();
  assert.equal(loadDayLimit(ROOT, dir), 5, "shipped");
  mkdirSync(join(dir, "out", "config"), { recursive: true });
  const say = (budget_usd_per_day: unknown): void => writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ budget_usd_per_day }));
  say(2);
  assert.equal(loadDayLimit(ROOT, dir), 2);
  say(null);
  assert.equal(loadDayLimit(ROOT, dir), undefined);
  say("ten");
  assert.throws(() => loadDayLimit(ROOT, dir), /budget_usd_per_day/);
  done();
});

test("health says how much room the stores have, and too little of it is red", () => {
  assert.deepEqual(roomLeft(5 * 2 ** 30), { ok: true, line: "· 5.0 GB free for the queue, the journal and the records" });
  const full = roomLeft(10 * 2 ** 20);
  assert.equal(full.ok, false);
  assert.match(full.line, /10 MB/);
});

test("health says that the jail is off, and is red when this machine wants one that does not stand", () => {
  const { dir, done } = fresh();
  assert.match(cli(dir, ["health", "crm-view"]).out, /jail is off/);
  mkdirSync(join(dir, "out", "config"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ sandbox: { mode: "bwrap" } }));
  for (const works of [true, false]) {
    // in a container of its own the system may forbid what bubblewrap needs, although the program is there
    writeFileSync(join(dir, "bwrap"), `#!/bin/sh\nexit ${works ? 0 : 1}\n`, { mode: 0o755 });
    const r = cli(dir, ["health", "crm-view"], { PATH: `${dir}:${process.env.PATH}` });
    assert.doesNotMatch(r.out, /jail is off/);
    assert.equal(/❌ .*the jail does not stand/.test(r.out), !works);
    assert.equal(r.code, works ? 0 : 1);
  }
  done();
});

test("a command nobody wrote, and an option nobody declared, stop before any work", () => {
  const { dir, done } = fresh();
  assert.equal(cli(dir, ["toString"]).code, 2);
  const r = cli(dir, ["pump", "--maks", "1"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /--maks/);
  done();
});

test("rehearse tries a worker's draft on the kept answers, says where it differs, and ends by the owner's measure", () => {
  const { dir, done } = fresh();
  const own = join(dir, "genome", "sorter");
  mkdirSync(join(own, "steps"), { recursive: true });
  writeFileSync(join(own, "config.json"), "{}");
  writeFileSync(join(own, "cell.toml"), `
name = "sorter"
domain = "demo"
workflow = "sort"
consumes = ["task.demo.asked"]
produces = []
queue_limit = 5
max_runs_per_hour = 5
needs = ["delivery", "journal", "budget", "clock", "model"]

[[steps]]
name = "sort"
executor = "shadow"
prompt = "p"
module = "steps/sort.mjs"
[steps.compare]
format = "json"
equal = ["kind"]
`);
  const draft = (rule: string): void => writeFileSync(join(own, "steps", "sort.mjs"), `export default (ctx) => ({ output: { text: JSON.stringify({ kind: ${rule} }) } });`);
  draft('"money"');
  assert.match(cli(dir, ["rehearse", "sorter/sort"]).out, /no cases of sorter\/sort yet/);
  const cases = join(dir, "out", "cells", "sorter", "cases", "sort");
  mkdirSync(cases, { recursive: true });
  const at = Date.now();
  const answered = [["an invoice", "money"], ["a letter", "people"]] as const;
  answered.forEach(([text, kind], i) =>
    writeFileSync(join(cases, `${String(at + i).padStart(14, "0")}-m${i}.json`), JSON.stringify({ at: new Date(at + i).toISOString(), runId: `m${i}`, type: "task.demo.asked", input: { text }, state: {}, output: { text: JSON.stringify({ kind }) }, costUsd: 0.02 })));
  const half = cli(dir, ["rehearse", "sorter/sort"]);
  assert.equal(half.code, 1);
  assert.match(half.out, /2 case\(s\).*\$0\.04/);
  assert.match(half.out, /✗ .* m1 — differs: .*kind/);
  assert.match(half.out, /1 of 2 compared agree/);
  draft('ctx.input.text.includes("invoice") ? "money" : "people"');
  assert.equal(cli(dir, ["rehearse", "sorter/sort"]).code, 0);
  assert.match(cli(dir, ["rehearse", "sorter/nothing"]).out, /has no step "nothing"/);
  done();
});

test("correct keeps the owner's words for the model, and says who will read them", () => {
  const { dir, done } = fresh();
  assert.match(cli(dir, ["correct", "lead-triage"]).out, /has no corrections/);
  const said = cli(dir, ["correct", "lead-triage", "Never take work in another city."]);
  assert.equal(said.code, 0, said.out);
  assert.match(said.out, /1\. Never take work in another city\.\n\nread before every answer .* by: judge\n/);
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"] }));
  assert.match(cli(dir, ["health", "lead-triage"]).out, /the owner's corrections \(1\)/);
  assert.match(cli(dir, ["correct", "crm-view", "be nicer"]).out, /asks no model/);
  assert.match(cli(dir, ["correct", "lead-triage", "--forget", "1"]).out, /has no corrections/);
  done();
});

/** The demo worker, switched on, with a model that answers `content`: a server of this test's own. */
async function demo(t: { after(fn: () => void): void }, dir: string, content: string): Promise<{ asked: unknown[]; env: NodeJS.ProcessEnv }> {
  const asked: unknown[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d: Buffer) => (text += d.toString()));
    req.on("end", () => {
      asked.push([req.url, (JSON.parse(text) as { model: string }).model]);
      res.end(JSON.stringify(req.url === "/api/show" ? { capabilities: ["completion"] } : { message: { content }, done_reason: "stop", prompt_eval_count: 7, eval_count: 5 }));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => server.close());
  mkdirSync(join(dir, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"] }));
  writeFileSync(join(dir, "out", "config", "cells", "triage-lite.json"), JSON.stringify({ enabled: true }));
  return { asked, env: envFor(dir, { STEM_CELL_MODEL_CMD: "ollama", STEM_CELL_MODEL: "tiny:1b", OLLAMA_HOST: `127.0.0.1:${(server.address() as AddressInfo).port}` }) };
}

// Issue 1 on GitHub, step by step: the command from the guide, the worker and the door as two processes, a look (2026-12-22).
test("a look at the demo worker's page through the door shows its last result and asks the model nothing", async (t) => {
  const { dir, done } = fresh();
  const spec = { clarity: "clear", title: "Blank login page in Safari", what: "Find out why the login page stays blank in Safari since the last deploy.", acceptance: ["the page opens in Safari"], questions: [], instructionsSpotted: "" };
  const { asked, env } = await demo(t, dir, JSON.stringify(spec));
  const run = (json: string) => collect(spawn(TSX, [join(ROOT, "scripts", "stem-cell.ts"), "run", "triage-lite", "--json", json], { cwd: ROOT, env }), { timeoutMs: 60_000, label: "stem-cell run" });
  await run('{"text":"The login page is blank after the last deploy, Safari only."}');
  const last = join(dir, "out", "cells", "triage-lite", "last.json");
  const first = readFileSync(last, "utf8");
  assert.equal((JSON.parse(first) as { ok: boolean }).ok, true);
  assert.equal(asked.length, 2, "what the model can do, and the question");

  /** starts a command that stays, and waits until it has said `word` */
  const stays = (args: string[], word: RegExp): Promise<string> => {
    // node itself: a killed tsx leaves the process it had started, and this test would wait for it
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "stem-cell.ts"), ...args], { cwd: ROOT, env });
    t.after(() => child.kill("SIGKILL"));
    let said = "";
    return new Promise((ready, failed) => {
      const hear = (d: Buffer): void => {
        said += d.toString();
        const found = word.exec(said);
        if (found) ready(found[1] ?? "");
      };
      child.stdout.on("data", hear);
      child.stderr.on("data", hear);
      child.once("exit", () => failed(new Error(`stem-cell ${args[0]} ended: ${said}`)));
    });
  };
  const [port] = await Promise.all([stays(["door", "--port", "0"], /http:\/\/127\.0\.0\.1:(\d+)/), stays(["cell", "triage-lite"], /triage-lite\/ on /)]);
  for (let look = 0; look < 2; look++) {
    const page = await fetch(`http://127.0.0.1:${port}/cell/triage-lite/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Blank login page in Safari/);
    assert.equal(asked.length, 2, "a look is not a question");
  }
  assert.match((await run("{}")).stdout, /draft \(ai\) skipped .*input\.text is 0/, "nothing to ask about");
  assert.equal(readFileSync(last, "utf8"), first);
  assert.equal(asked.length, 2);
  done();
});

test("STEM_CELL_MODEL_CMD=ollama asks the machine that OLLAMA_HOST names, and the call is free", async (t) => {
  const { dir, done } = fresh();
  // not spawnSync: this process has to answer the command it started
  const { asked, env } = await demo(t, dir, "I would rather not.");
  await collect(spawn(TSX, [join(ROOT, "scripts", "stem-cell.ts"), "run", "triage-lite", "--json", '{"text":"The page is blank."}'], { cwd: ROOT, env }), { timeoutMs: 60_000, label: "stem-cell run" });

  assert.deepEqual(asked, [["/api/show", "tiny:1b"], ["/api/chat", "tiny:1b"]]);
  const journal = new SqliteJournal(join(dir, "out", "events.sqlite"));
  const [draft] = journal.read({ cell: "triage-lite", step: "draft" });
  assert.deepEqual([draft?.status, draft?.costUsd, draft?.countedUsd, draft?.tokens], ["ok", 0, undefined, { input: 7, output: 5 }]);
  journal.close();
  done();
});

test("pump does not say that nothing waits while a message waits for the model", () => {
  const { dir, done } = fresh();
  mkdirSync(join(dir, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"] }));
  writeFileSync(join(dir, "out", "config", "cells", "triage-lite.json"), JSON.stringify({ enabled: true }));
  const nobodyHome = { STEM_CELL_MODEL_CMD: "ollama", STEM_CELL_MODEL: "tiny:1b", OLLAMA_HOST: "127.0.0.1:1" };
  assert.match(cli(dir, ["run", "triage-lite", "--json", '{"text":"The page is blank."}'], nobodyHome).out, /waits in the queue, do not send it again/);

  const again = cli(dir, ["pump", "triage-lite"], nobodyHome).out;
  assert.match(again, /1 message\(s\) wait/);
  assert.doesNotMatch(again, /nothing was waiting|message\(s\) handled/);
  assert.match(cli(dir, ["pump", "crm-view"]).out, /nothing was waiting/);

  // with the jail every worker has a process of its own, and nobody was left to say it (2026-12-23)
  for (const mode of ["off", ...(canJail() ? ["bwrap"] : [])]) {
    const set = (enabled: boolean): void => {
      writeFileSync(join(dir, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["corpus.egress"], sandbox: { mode } }));
      writeFileSync(join(dir, "out", "config", "cells", "triage-lite.json"), JSON.stringify({ enabled }));
    };
    set(true);
    assert.match(cli(dir, ["pump"], nobodyHome).out, /^1 message\(s\) wait in the queue/m, mode);
    set(false);
    const off = cli(dir, ["pump"]).out;
    assert.match(off, /triage-lite: off here, and what has come for them waits/, mode);
    assert.doesNotMatch(off, /nothing was waiting|wait in the queue/, mode);
  }
  done();
});

test("a copy that stays silent is one thing to look at, and it closes when the copy is back", () => {
  const { dir, done } = fresh();
  const beats = join(dir, "out", "heartbeat");
  mkdirSync(beats, { recursive: true });
  const beat = (at: number): void => {
    const when = new Date(at).toISOString();
    writeFileSync(join(beats, "crm-view_1.json"), JSON.stringify({ id: "crm-view:1", role: "cell", pid: process.pid, startedAt: when, beatAt: when, everyMs: 15_000 }));
  };
  const waiting = (): number => {
    const journal = new SqliteJournal(join(dir, "out", "events.sqlite"));
    const n = humanInbox(journal).length;
    journal.close();
    return n;
  };
  beat(Date.now() - 3_600_000);
  assert.equal(cli(dir, ["supervise"]).code, 3);
  assert.equal(cli(dir, ["supervise"]).code, 3);
  assert.equal(waiting(), 1);
  beat(Date.now());
  assert.equal(cli(dir, ["supervise"]).code, 0);
  assert.equal(waiting(), 0);
  done();
});

test("view makes a link for one person, lists who may look, and takes it back", () => {
  const { dir, done } = fresh();
  const env = { STEM_CELL_VIEW_URL: "https://look.example/" };
  assert.match(cli(dir, ["view"]).out, /nobody but you may look here/);
  const r = cli(dir, ["view", "add", "marina", "--pages", "dashboard,runs-page", "--days", "7"], env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /marina may look at dashboard, runs-page until \d{4}-\d\d-\d\d/);
  assert.match(r.out, /https:\/\/look\.example\/view\/[\w-]{32}\n/);
  assert.match(cli(dir, ["view"]).out, /marina: dashboard, runs-page · until .* · has not looked yet/);
  assert.match(cli(dir, ["view", "add", "x", "--pages", "weekly-digest"]).out, /has no page/);
  assert.match(cli(dir, ["view", "add", "x", "--pages", "nobody"]).out, /no worker "nobody"/);
  assert.match(cli(dir, ["view", "add", "x", "--pages", "office"]).out, /office is switched off here/);
  assert.equal(cli(dir, ["view", "remove", "marina"]).code, 0);
  assert.equal(cli(dir, ["view", "remove", "marina"]).code, 1);
  done();
});

// Issue 3 on GitHub: a worker stood still, and 250 old scans lay in its queue (2026-12-24).
test("queue shows what lies there, and drops the old part of it only when told twice", () => {
  const { dir, done } = fresh();
  assert.match(cli(dir, ["queue"]).out, /nothing lies in the queue/);
  const at = (ago: number) => ({ clock: { now: () => Date.now() - ago, sleep: async () => {} } });
  const HOUR = 3_600_000;
  const scan = (key: string) => ({ idemKey: key, type: "task.leads.scan_due", body: "{}" });
  const put = (ago: number, key: string, type = "task.leads.scan_due"): void => {
    const bus = new Spool(join(dir, "out", "bus.sqlite"), at(ago));
    bus.enqueue("sslv-it-collect", { ...scan(key), type });
    bus.close();
  };
  put(5 * HOUR, "a");
  put(4 * HOUR, "b");
  put(4 * HOUR, "c", "task.leads.other");
  put(0, "d");
  const look = (): string[] => {
    const bus = new Spool(join(dir, "out", "bus.sqlite"));
    const keys = bus.lying("sslv-it-collect").map((l) => l.idemKey);
    bus.close();
    return keys;
  };
  assert.match(cli(dir, ["queue"]).out, /sslv-it-collect · 4 lying \(its limit is 20\)\n +3 × task\.leads\.scan_due/);

  const which = ["queue", "drop", "sslv-it-collect", "--type", "task.leads.scan_due", "--older", "3h"];
  const asked = cli(dir, which);
  assert.match(asked.out, /would lose 2 message\(s\).*nothing has changed/);
  assert.deepEqual([asked.code, look()], [0, ["a", "b", "c", "d"]]);

  assert.match(cli(dir, [...which, "--yes"]).out, /lost 2 message\(s\)/);
  assert.deepEqual(look(), ["c", "d"]);
  const journal = new SqliteJournal(join(dir, "out", "events.sqlite"));
  const [line, ...more] = journal.readRaw().filter((e) => e.kind === "queue_drop");
  assert.deepEqual([line?.cell, line?.count, (line?.messages as { key: string }[]).map((x) => x.key), more.length], ["sslv-it-collect", 2, ["a", "b"], 0]);
  assert.equal(journal.read().length, 0, "it is no step");
  journal.close();

  for (const wrong of [["queue", "drop"], ["queue", "--yes"], ["queue", "sslv-it-collect", "--older", "3h"], ["queue", "drop", "nobody"], [...which.slice(0, -1), "soon"]]) assert.equal(cli(dir, wrong).code, 1, wrong.join(" "));
  assert.equal(look().length, 2);
  done();
});
