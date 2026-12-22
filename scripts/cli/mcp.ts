// The read-only MCP server on stdio.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Medium } from "@stem-cell/medium";
import { loadLayeredConfig, loadPolicy } from "../../cell/src/config.js";
import { OrganismRegistry } from "../../cell/src/genomes.js";
import { handleMcp } from "../../cell/src/mcp.js";
import { INSTANCE, ROOT, VERSION, registry, rootOf } from "./context.js";
import { openDecisions } from "./reports.js";

export async function mcp(m: Medium): Promise<number> {
  // The MCP door on stdio, read-only (cell/src/mcp.ts). One JSON message per line in, one answer per
  // line out. A client registers it as: {"command": "npx", "args": ["tsx", "scripts/stem-cell.ts", "mcp"],
  // "cwd": "<this checkout>", "env": {"STEM_CELL_INSTANCE": "<the instance>"}}.
  const policy = loadPolicy(ROOT, INSTANCE);
  const deps = {
    journal: m.journal, delivery: m.delivery, budget: m.budget, policy, now: () => Date.now(), version: VERSION,
    registry: registry ?? new OrganismRegistry(join(ROOT, "registry", "cells.toml"), ROOT, INSTANCE),
    isEnabled: (name: string) => {
      const cellRoot = rootOf(name);
      if (!existsSync(cellRoot)) return true;
      return loadLayeredConfig<{ enabled?: boolean }>(ROOT, cellRoot, {}, { cellName: name, instanceRoot: INSTANCE }).enabled !== false;
    },
    decisions: openDecisions,
  };
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      continue;
    }
    const answer = handleMcp(msg, deps);
    if (answer) process.stdout.write(JSON.stringify(answer) + "\n");
  }
  return 0;
}
