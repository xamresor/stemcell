// The MCP door: an agent asks this organism what it is doing.
//
// WHY (2026-12-17). Every agent platform we compared against can be reached from Claude, Cursor or Codex
// through MCP; ours could only be read in a browser or a terminal. The owner's agent is where the owner
// already asks questions, so the answers should be reachable there too.
//
// READ-ONLY, on purpose. Three tools answer the three questions an owner asks most — which workers there
// are, what ran, what waits for a person — from the SAME observations the console pages draw (invariant 7:
// one journal, every report reads it). Nothing here sends a message, starts a run or spends money. A door
// that can is a separate decision, and under MCP it would ask the person first (elicitation), which a
// read-only door never needs.
//
// The protocol: JSON-RPC 2.0, one message in, one answer out (or none, for a notification). Stateless,
// so `server/discover` (spec 2026-07-28) answers what `initialize` answers, without a session. The
// transport — stdio — is the command's business (`stem-cell mcp`), not this module's.
import type { BudgetPort, DeliveryPort, JournalPort } from "@stem-cell/medium";
import type { Policy } from "./config.js";
import type { AnyRegistry } from "./registry.js";
import { organismView, runsView, type RunStatus } from "./observe.js";
import { humanInbox } from "./projections.js";

export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const STATELESS_PROTOCOL = "2026-07-28";

export interface McpDeps {
  journal: JournalPort;
  delivery: DeliveryPort;
  budget: BudgetPort;
  registry: AnyRegistry;
  policy: Policy;
  now: () => number;
  version: string;
  isEnabled?: (name: string) => boolean;
  scheduledTypes?: string[];
  /** open decisions from human-inbox's own projection on disk, when this instance has one */
  decisions?: () => { id: string; title: string; owner: string; dueAt: string; options: string[] }[];
}

type Json = Record<string, unknown>;
interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: { readOnlyHint: true; openWorldHint: false };
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export const MCP_TOOLS: ToolDef[] = [
  {
    name: "workers",
    title: "Workers",
    description: "The workers switched on here, and the chains they form: what each takes and gives, its queue, dead messages, runs in the last hour, and how many of its runs wait for a person. Also money spent against the limit.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: "runs",
    title: "Runs",
    description: "Recent runs, newest first: worker, outcome (ok, needs_human, failed), time, cost, and every step with who did it (code or the model). Filter by worker and outcome.",
    inputSchema: {
      type: "object",
      properties: {
        cell: { type: "string", description: "only this worker" },
        status: { type: "string", enum: ["ok", "needs_human", "failed"] },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "waiting",
    title: "Waiting for a person",
    description: "What waits for the owner: runs that stopped and need a person (with the reason), and open decisions with their options and due date.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
];

const INSTRUCTIONS =
  "Stem Cell runs small AI workers on this machine. These tools only read: `workers` for what is running, `runs` for what happened (filter by status=failed to find trouble), `waiting` for what needs the owner. Money is in US dollars. Nothing here can start or stop work.";

const ok = (id: unknown, result: Json) => ({ jsonrpc: "2.0", id, result });
const err = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

function serverInfo(d: McpDeps) {
  return { name: "stem-cell", title: "Stem Cell", version: d.version };
}

function runTool(name: string, args: Json, d: McpDeps): Json {
  switch (name) {
    case "workers": {
      const v = organismView({
        journal: d.journal, delivery: d.delivery, budget: d.budget, registry: d.registry, policy: d.policy, nowMs: d.now(),
        ...(d.isEnabled ? { isEnabled: d.isEnabled } : {}),
        ...(d.scheduledTypes ? { scheduledTypes: d.scheduledTypes } : {}),
      });
      return {
        cells: v.cells.map((c) => ({
          name: c.name, domain: c.domain, ...(c.workflow ? { workflow: c.workflow } : {}), consumes: c.consumes, produces: c.produces, backlog: c.backlog, dead: c.dead,
          runsLastHour: c.runsLastHour, waitingForAPerson: c.waitingForAPerson,
          ...(c.lastStatus ? { lastStatus: c.lastStatus } : {}), ...(c.lastEventTs ? { lastEventTs: c.lastEventTs } : {}),
        })),
        chains: v.chains,
        totals: v.totals,
      };
    }
    case "runs": {
      const status = typeof args.status === "string" && ["ok", "needs_human", "failed"].includes(args.status) ? (args.status as RunStatus) : undefined;
      const limit = Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit as number)) : 20;
      const v = runsView(d.journal, { ...(typeof args.cell === "string" && args.cell ? { cell: args.cell } : {}), ...(status ? { status } : {}), limit });
      return { runs: v.runs, totals: v.totals };
    }
    case "waiting":
      return { stuck: humanInbox(d.journal), decisions: d.decisions ? d.decisions() : [] };
    default:
      throw new UnknownTool(name);
  }
}

class UnknownTool extends Error {}

/** One JSON-RPC message → its answer, or `undefined` for a notification. Never throws. */
export function handleMcp(msg: unknown, d: McpDeps): Json | undefined {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return err(null, -32600, "invalid request");
  const m = msg as Json;
  if (!("id" in m)) return undefined; // a notification gets no answer and starts nothing
  const id = m.id;
  if (m.jsonrpc !== "2.0") return err(id, -32600, "invalid request");
  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Json;
  try {
    switch (m.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const proto = (SUPPORTED_PROTOCOLS as readonly unknown[]).includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        return ok(id, { protocolVersion: proto, capabilities: { tools: {} }, serverInfo: serverInfo(d), instructions: INSTRUCTIONS });
      }
      case "server/discover":
        return ok(id, { supportedVersions: [STATELESS_PROTOCOL, ...SUPPORTED_PROTOCOLS], capabilities: { tools: {} }, serverInfo: serverInfo(d), instructions: INSTRUCTIONS });
      case "ping":
        return ok(id, {});
      case "tools/list":
        return ok(id, { tools: MCP_TOOLS });
      case "tools/call": {
        const name = params.name;
        const args = (params.arguments ?? {}) as Json;
        if (typeof name !== "string" || !MCP_TOOLS.some((t) => t.name === name)) return err(id, -32602, `unknown tool: ${String(name)}`);
        if (!args || typeof args !== "object" || Array.isArray(args)) return err(id, -32602, "arguments must be an object");
        try {
          const out = runTool(name, args, d);
          return ok(id, { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false });
        } catch (e) {
          if (e instanceof UnknownTool) return err(id, -32602, `unknown tool: ${name}`);
          return ok(id, { content: [{ type: "text", text: `(error: ${(e as Error).message})` }], isError: true });
        }
      }
      default:
        return err(id, -32601, `method not found: ${String(m.method)}`);
    }
  } catch (e) {
    return err(id, -32603, `internal error: ${(e as Error).message.slice(0, 200)}`);
  }
}
