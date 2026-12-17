// The Codex adapter is judged by the events it reads, not by the exit code it gets. A CLI that prints
// {"type":"error"} and exits 0 (seen 2026-09-08 on an expired login) must be a failed call, and a CLI
// that answers must hand back the text plus the tokens it reported — never a price it did not measure.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import type { spawn } from "node:child_process";
import { CodexCliModel, parseEvents } from "../src/model-codex.js";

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
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const o = args.indexOf("-o");
    setImmediate(() => {
      if (s.last !== undefined && o >= 0) writeFileSync(args[o + 1]!, s.last);
      if (s.stdout) child.stdout.emit("data", s.stdout);
      if (s.stderr) child.stderr.emit("data", s.stderr);
      child.emit("close", s.code ?? 0);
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
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: OK, last: "ping pong" }, seen) });
  const r = await m.call({ prompt: "two words", capUsd: 0.05 });
  assert.equal(r.text, "ping pong");
  assert.equal(r.costUsd, 0);
  assert.deepEqual(r.tokens, { input: 120, cachedInput: 100, output: 3 });
  const a = seen.args[0]!;
  assert.equal(a[0], "codex");
  assert.equal(a[1], "exec");
  assert.ok(a.includes("--json") && a.includes("--ephemeral") && a.includes("--skip-git-repo-check"));
  assert.equal(a[a.indexOf("-s") + 1], "read-only");
  assert.equal(a[a.length - 1], "two words");
});

test("without the -o file the last agent_message is the answer", async () => {
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: OK }, { args: [] }) });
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
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: bad, code: 0 }, { args: [] }) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0.05 }), /reported an error: Your access token/);
});

test("no events at all names the exit code and stderr", async () => {
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: "", stderr: "not logged in", code: 1 }, { args: [] }) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0.05 }), /exited 1 and wrote no JSON events: not logged in/);
});

test("a cap of zero is refused before anything is spawned", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ spawnFn: fakeSpawn({ stdout: OK }, seen) });
  await assert.rejects(m.call({ prompt: "x", capUsd: 0 }), /authorised nothing/);
  assert.equal(seen.args.length, 0);
});

test("the model id goes through as -m and into the port name", async () => {
  const seen = { args: [] as string[][] };
  const m = new CodexCliModel({ model: "gpt-5-mini", spawnFn: fakeSpawn({ stdout: OK, last: "ping pong" }, seen) });
  assert.equal(m.name, "cli:codex:gpt-5-mini");
  await m.call({ prompt: "x", capUsd: 0.05 });
  const a = seen.args[0]!;
  assert.equal(a[a.indexOf("-m") + 1], "gpt-5-mini");
});

test("parseEvents ignores non-JSON noise between events", () => {
  const ev = parseEvents('Reading additional input from stdin...\n{"type":"turn.started"}\ngarbage\n{"type":"turn.completed"}\n');
  assert.deepEqual(ev.map((e) => e.type), ["turn.started", "turn.completed"]);
});
