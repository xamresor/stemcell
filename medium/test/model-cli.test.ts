// The Claude CLI adapter, judged by the command line it builds.
//
// Why (2026-12-17). The adapter used a DENY list: Bash, Write, Edit, WebFetch and a few more. Everything
// not on the list stayed open, and a check on a real machine showed what that means: a model step read a
// file outside its folder, and saw every service connected to the owner's account — mail, calendar, cloud
// triggers. A worker that reads mail from strangers must not hand the model that. So the list is now an
// ALLOW list that starts empty: no built-in tools, no connected services, none of the owner's own settings.
// A step that must read a codebase says so in its manifest and gets exactly the read tools.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { CliModel } from "../src/model-cli.js";
import { CodexCliModel } from "../src/model-codex.js";

function fakeSpawn(seen: { args: string[][] }): typeof spawn {
  return ((cmd: string, args: string[]) => {
    seen.args.push([cmd, ...args]);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): void };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.on("end", () => child.emit("close", 0));
      child.stdout.end(JSON.stringify({ result: "ok", total_cost_usd: 0.01 }));
    });
    return child;
  }) as unknown as typeof spawn;
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("by default the model gets no tools, no connected services and none of the owner's settings", async () => {
  const seen = { args: [] as string[][] };
  await new CliModel({ spawnFn: fakeSpawn(seen) }).call({ prompt: "p", capUsd: 1 });
  const a = seen.args[0]!;
  assert.equal(after(a, "--tools"), "", "an empty list: no Read, no Bash, nothing");
  assert.ok(a.includes("--strict-mcp-config"), "the services connected to the owner's account stay out");
  assert.equal(after(a, "--setting-sources"), "", "the owner's own permissions and hooks do not apply to a worker");
  assert.ok(!a.includes("--disallowedTools"), "a deny list is what let everything else through");
});

// Linux takes 128 KB for one word of a command line. Found on 2026-12-23: a model was to write code from two hundred kept
// answers, and "spawn E2BIG" came back. A command line is also read by everybody on the machine (`ps`).
test("the question goes in by the front door: longer than a command line may be, and in nobody's list of processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "question-"));
  const program = (name: string, answer: string): string => {
    const file = join(dir, name);
    writeFileSync(file, `#!/usr/bin/env node\nconst said = require("node:fs").readFileSync(0, "utf8");\nconst seen = process.argv.slice(2).some((a) => a.includes("письмо"));\nconst text = said.length + " letters, " + (seen ? "seen" : "not seen") + " by others";\n${answer}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const prompt = "письмо ".repeat(50_000);
  const claude = program("claude", 'console.log(JSON.stringify({ result: text, total_cost_usd: 0.01 }));');
  assert.equal((await new CliModel({ command: claude }).call({ prompt, capUsd: 1 })).text, "350000 letters, not seen by others");
  const codex = program("codex", 'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));');
  assert.equal((await new CodexCliModel({ command: codex, jail: "off", loginStatus: () => "" }).call({ prompt, capUsd: 1 })).text, "350000 letters, not seen by others");
  rmSync(dir, { recursive: true, force: true });
});

test("a step that declared read tools gets exactly those", async () => {
  const seen = { args: [] as string[][] };
  await new CliModel({ spawnFn: fakeSpawn(seen) }).call({ prompt: "p", capUsd: 1, tools: ["Read", "Grep"] });
  assert.equal(after(seen.args[0]!, "--tools"), "Read,Grep");
  assert.ok(seen.args[0]!.includes("--strict-mcp-config"));
});

test("a tool that is not a read tool is refused before anything is started", async () => {
  const seen = { args: [] as string[][] };
  await assert.rejects(() => new CliModel({ spawnFn: fakeSpawn(seen) }).call({ prompt: "p", capUsd: 1, tools: ["Bash"] }), /Bash/);
  assert.equal(seen.args.length, 0);
});

test("extra folders reach the CLI only together with read tools", async () => {
  const seen = { args: [] as string[][] };
  const m = new CliModel({ spawnFn: fakeSpawn(seen) });
  await m.call({ prompt: "p", capUsd: 1, tools: ["Read"], readDirs: ["/srv/code", "relative/ignored"] });
  await m.call({ prompt: "p", capUsd: 1, readDirs: ["/srv/code"] });
  assert.equal(after(seen.args[0]!, "--add-dir"), "/srv/code");
  assert.ok(!seen.args[0]!.includes("relative/ignored"));
  assert.ok(!seen.args[1]!.includes("--add-dir"), "no tools, nothing to widen");
});

test("an outside service is reachable only through the deployment's file, and only by tools named one by one", async () => {
  const seen = { args: [] as string[][] };
  const m = new CliModel({ spawnFn: fakeSpawn(seen) });
  await m.call({ prompt: "p", capUsd: 1, mcpTools: ["mcp__atlassian__getJiraIssue", "mcp__atlassian"], mcpConfig: "/srv/i/out/config/mcp/c.json" });
  await m.call({ prompt: "p", capUsd: 1, mcpTools: ["mcp__atlassian__getJiraIssue"] });
  const a = seen.args[0]!;
  assert.equal(after(a, "--mcp-config"), "/srv/i/out/config/mcp/c.json");
  assert.equal(after(a, "--allowedTools"), "mcp__atlassian__getJiraIssue", "a whole server is never allowed");
  assert.ok(a.includes("--strict-mcp-config"), "nothing from the owner's own account comes along");
  assert.ok(!seen.args[1]!.includes("--allowedTools"), "tools without the deployment's file reach nothing");
});
