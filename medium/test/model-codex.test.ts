// The Codex adapter is judged by the events it reads, not by the exit code it gets. A CLI that prints
// {"type":"error"} and exits 0 (seen 2026-09-08 on an expired login) must be a failed call, and a CLI
// that answers must hand back the text plus the tokens it reported — never a price it did not measure.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { writeFileSync } from "node:fs";
import type { spawn } from "node:child_process";
import { CodexCliModel, codexJailArgs, parseEvents } from "../src/model-codex.js";

interface Scripted {
  stdout?: string;
  stderr?: string;
  code?: number;
  /** write this into the -o file, the way codex does */
  last?: string;
}

function fakeSpawn(s: Scripted, seen: { args: string[][] }): typeof spawn {
  return ((cmd: string, args: string[]) => {
    seen.args.push([cmd, ...args]);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): void };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    const o = args.indexOf("-o");
    setImmediate(() => {
      if (s.last !== undefined && o >= 0) writeFileSync(args[o + 1]!, s.last);
      child.stdout.on("end", () => child.emit("close", s.code ?? 0));
      child.stderr.end(s.stderr ?? "");
      child.stdout.end(s.stdout ?? "");
    });
    return child;
  }) as unknown as typeof spawn;
}

const OK = [
  '{"type":"thread.started","thread_id":"t1"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"ping pong"}}',
  '{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":100,"output_tokens":3}}',
  "",
].join("\n");

test("a completed turn returns the text, zero dollars and the tokens the CLI reported", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ jail: "off", spawnFn: fakeSpawn({ stdout: OK, last: "ping pong" }, seen) });
  const r = await m.call({ prompt: "two words", capUsd: 0.05 });
  assert.equal(r.text, "ping pong");
  assert.equal(r.costUsd, 0);
  assert.deepEqual(r.tokens, { input: 120, cachedInput: 100, output: 3 });
  const a = seen.args[0]!;
  assert.equal(a[0], "codex");
  assert.equal(a[1], "exec");
  assert.ok(a.includes("--json") && a.includes("--ephemeral") && a.includes("--skip-git-repo-check"));
  assert.equal(a[a.indexOf("-s") + 1], "read-only");
  assert.equal(a[a.length - 1], "-", "the question comes in on stdin");
});

test("without the -o file the last agent_message is the answer", async () => {
  const m = new CodexCliModel({ jail: "off", spawnFn: fakeSpawn({ stdout: OK }, { args: [] }) });
  const r = await m.call({ prompt: "x", capUsd: 0.05 });
  assert.equal(r.text, "ping pong");
});

test("an error event is a failed call even when the process exits 0", async () => {
  const bad = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"turn.started"}',
    '{"type":"error","message":"Your access token could not be refreshed"}',
    '{"type":"turn.failed","error":{"message":"Your access token could not be refreshed"}}',
  ].join("\n");
  const m = new CodexCliModel({ jail: "off", spawnFn: fakeSpawn({ stdout: bad, code: 0 }, { args: [] }) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0.05 }), /reported an error: Your access token/);
});

test("no events at all names the exit code and stderr", async () => {
  const m = new CodexCliModel({ jail: "off", spawnFn: fakeSpawn({ stdout: "", stderr: "not logged in", code: 1 }, { args: [] }) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0.05 }), /exited 1 and wrote no JSON events: not logged in/);
});

test("a cap of zero is refused before anything is spawned", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ jail: "off", spawnFn: fakeSpawn({ stdout: OK }, seen) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0 }), /authorised nothing/);
  assert.equal(seen.args.length, 0);
});

test("the model id goes through as -m and into the port name", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ model: "gpt-5-mini", spawnFn: fakeSpawn({ stdout: OK, last: "ping pong" }, seen), hasBwrap: () => true, resolveExe: () => "/opt/codex" });
  assert.equal(m.name, "cli:codex:gpt-5-mini");
  await m.call({ prompt: "x", capUsd: 0.05 });
  const a = seen.args[0]!;
  assert.equal(a[a.indexOf("-m") + 1], "gpt-5-mini");
});

test("parseEvents ignores non-JSON noise between events", () => {
  const ev = parseEvents('Reading additional input from stdin...\n{"type":"turn.started"}\ngarbage\n{"type":"turn.completed"}\n');
  assert.deepEqual(ev.map((e) => e.type), ["turn.started", "turn.completed"]);
});

// The jail (2026-12-17): `-s read-only` stops writing, not reading. Measured on a real machine, a Codex step
// read a file outside its folder. Codex has no "no tools" switch, so the whole CLI runs in a root that holds
// nothing but what one call needs.
test("by default the CLI runs inside bubblewrap, with a root that has no home, no /etc secrets and no other cell", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: OK, last: "ok" }, seen), hasBwrap: () => true, resolveExe: () => "/home/o/.codex/bin/codex" });
  await m.call({ prompt: "p", capUsd: 0.05, cwd: "/srv/sc/genome/lead-triage" });
  const a = seen.args[0]!;
  assert.equal(a[0], "bwrap");
  assert.ok(a.includes("--unshare-all"));
  assert.ok(!a.some((x, i) => x === "/" && a[i - 1] === "--ro-bind"), "the whole disk is not mounted");
  const i = a.indexOf("/srv/sc/genome/lead-triage");
  assert.equal(a[i - 1], "--ro-bind", "the step's own folder is there, read-only");
  assert.equal(a[a.indexOf("--") + 1], "/home/o/.codex/bin/codex");
  assert.equal(a[a.length - 1], "-");
});

test("no bubblewrap means no call, and the error says how to switch the jail off on purpose", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: OK }, seen), hasBwrap: () => false, resolveExe: () => "/usr/bin/codex" });
  await assert.rejects(() => m.call({ prompt: "p", capUsd: 0.05 }), /bubblewrap is not installed.*STEM_CELL_CODEX_JAIL=off/s);
  assert.equal(seen.args.length, 0);
});

test("folders a step declared it reads are mounted read-only, and only with read tools", () => {
  const base = { exe: "/opt/codex/codex", home: "/home/o", scratch: "/tmp/s", cwd: "/srv/cell" };
  const a = codexJailArgs({ ...base, readDirs: ["/srv/code"] });
  assert.equal(a[a.indexOf("/srv/code") - 1], "--ro-bind");
  assert.equal(a[a.indexOf("/opt/codex") - 1], "--ro-bind", "a binary outside ~/.codex and /usr is made visible");
  assert.equal(a[a.indexOf("/home/o/.codex") - 1], "--bind", "its login lives there and is refreshed");
});
