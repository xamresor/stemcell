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
import { PassThrough } from "node:stream";
import type { spawn } from "node:child_process";
import { CliModel } from "../src/model-cli.js";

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
