// The MCP door: an agent (Claude, Cursor, Codex) asks this organism what it is doing, over stdio.
//
// Read-only on purpose (2026-12-17). Three questions an owner asks most — which workers there are, what ran,
// what waits for a person — answered from the same observations the console pages draw. Nothing here can
// start work or spend money; a door that can is a separate decision with its own confirmation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryDelivery, MemoryJournal, fixedClock } from "@stem-cell/medium";
import { handleMcp, MCP_TOOLS, type McpDeps } from "../src/mcp.js";
import { DEFAULT_POLICY } from "../src/config.js";
import { StaticRegistry } from "../src/registry.js";

function deps(): McpDeps {
  const clock = fixedClock();
  const journal = new MemoryJournal(clock);
  journal.append({ runId: "r1", cell: "lead-triage", step: "judge", executor: "ai", ms: 900, outputHash: "h", costUsd: 0.02 });
  journal.append({ runId: "r2", cell: "day-brief", step: "write", executor: "ai", ms: 10, outputHash: "h", status: "needs_human", note: "no calendar access" });
  return {
    journal,
    delivery: new MemoryDelivery({ clock }),
    budget: { spent: () => 0.02, limit: () => 5 } as unknown as McpDeps["budget"],
    registry: new StaticRegistry([
      { name: "lead-triage", domain: "leads", workflow: "lead-triage", consumes: ["task.leads.collected"], produces: ["task.leads.judged"], cell_contract_version: 1 },
      { name: "day-brief", domain: "day", workflow: "day-brief", consumes: [], produces: [], cell_contract_version: 1 },
    ]),
    policy: DEFAULT_POLICY,
    now: () => clock.now(),
    version: "3.22.0",
  };
}

const call = (d: McpDeps, name: string, args: Record<string, unknown> = {}) =>
  handleMcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, d) as { result: { content: { text: string }[]; structuredContent: Record<string, unknown>; isError: boolean } };

test("initialize answers with a version the client asked for, or ours", () => {
  const r = handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, deps()) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: Record<string, unknown> } };
  assert.equal(r.result.protocolVersion, "2025-06-18");
  assert.equal(r.result.serverInfo.name, "stem-cell");
  assert.ok(r.result.capabilities.tools);
  const odd = handleMcp({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, deps()) as { result: { protocolVersion: string } };
  assert.equal(odd.result.protocolVersion, "2025-06-18");
});

test("server/discover (2026-07-28, stateless) says the same without a session", () => {
  const r = handleMcp({ jsonrpc: "2.0", id: 1, method: "server/discover" }, deps()) as { result: { supportedVersions: string[] } };
  assert.equal(r.result.supportedVersions[0], "2026-07-28");
});

test("a notification gets no answer, and a message without jsonrpc 2.0 is an invalid request", () => {
  assert.equal(handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, deps()), undefined);
  const bad = handleMcp({ id: 3, method: "ping" }, deps()) as { error: { code: number } };
  assert.equal(bad.error.code, -32600);
});

test("the tools are read-only, and say so to the client", () => {
  const r = handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
  assert.deepEqual(r.result.tools.map((t) => t.name).sort(), ["runs", "waiting", "workers"]);
  for (const t of r.result.tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  assert.equal(MCP_TOOLS.length, 3);
});

test("runs: grouped by run, filtered, with the cost layer 2 added up", () => {
  const all = call(deps(), "runs");
  assert.equal(all.result.isError, false);
  assert.match(all.result.content[0]!.text, /lead-triage/);
  const failed = call(deps(), "runs", { status: "needs_human" });
  const runs = (failed.result.structuredContent.runs as { runId: string }[]).map((r) => r.runId);
  assert.deepEqual(runs, ["r2"]);
});

test("workers: what each worker takes and gives, and what it owes", () => {
  const r = call(deps(), "workers");
  const names = (r.result.structuredContent.cells as { name: string }[]).map((c) => c.name).sort();
  assert.deepEqual(names, ["day-brief", "lead-triage"]);
  assert.deepEqual(r.result.structuredContent.chains, [], "each of them names a chain that nobody else is in");
});

test("waiting: the run that needs a person, with its reason", () => {
  const r = call(deps(), "waiting");
  assert.match(r.result.content[0]!.text, /no calendar access/);
});

test("an unknown tool is an error answer of that message, not a crash", () => {
  const r = handleMcp({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "send_mail", arguments: {} } }, deps()) as { error: { code: number } };
  assert.equal(r.error.code, -32602);
});
