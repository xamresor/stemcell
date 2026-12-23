// A stand-in for an MCP server, of either era. `reply` is what it says to one message. Run as a program it speaks over
// stdin and stdout, and FAKE says how it misbehaves: {"era": "legacy", "deaf": true, "startMs": 500, …}.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TOOLS = [
  { name: "send", description: "Sends a text", inputSchema: { type: "object", properties: { to: { type: "string" }, text: { type: "string" } }, required: ["to", "text"] }, annotations: { destructiveHint: false } },
  { name: "find", description: "Looks something up", inputSchema: { type: "object", properties: { q: { type: "string" } } }, annotations: { readOnlyHint: true } },
];
const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";

const result = (id, r) => ({ jsonrpc: "2.0", id, result: r });
const error = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });

/** What a tool says. The name of the tool asked for decides, so a test reads as what it is about. */
function call(id, { name, arguments: args = {} }, more) {
  switch (name) {
    case "send":
      return result(id, { ...more, content: [{ type: "text", text: `sent to ${args.to}` }], structuredContent: { id: 7, args } });
    case "find":
      return result(id, { ...more, content: [{ type: "text", text: JSON.stringify([{ title: "one" }]) }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }, { type: "resource_link", uri: "file:///a.txt", name: "a" }] });
    case "where": {
      const seen = (p) => { try { return readdirSync(p); } catch (e) { return e.code; } };
      return result(id, { ...more, content: [{ type: "text", text: JSON.stringify({ home: process.env.HOME, cwd: process.cwd(), env: Object.keys(process.env).sort(), sees: (args.paths ?? []).map(seen) }) }] });
    }
    case "no":
      return result(id, { ...more, content: [{ type: "text", text: "the mailbox is full" }], isError: true });
    case "big":
      return result(id, { ...more, content: [{ type: "text", text: "x".repeat(9 * 1024 * 1024) }] });
    case "asks":
      return result(id, { resultType: "input_required", inputRequests: { login: { method: "elicitation/create", params: { mode: "form", message: "Which account?" } } }, requestState: "s" });
    case "trouble":
      return error(id, -32603, "something broke inside");
    case "slow":
      return new Promise((done) => setTimeout(() => done(result(id, { ...more, content: [{ type: "text", text: "slow, but here" }] })), args.ms));
    case "silence":
      return undefined;
    default:
      return error(id, -32602, `Unknown tool: ${name}`);
  }
}

/** One message in, one answer out, or nothing. `f` = how it misbehaves. */
export function reply(m, f = {}) {
  if (m.id === undefined) return undefined;
  const params = m.params ?? {};
  if ((f.era ?? "modern") === "modern") {
    const asked = params._meta?.["io.modelcontextprotocol/protocolVersion"];
    const versions = f.versions ?? [MODERN];
    if (asked === undefined) return error(m.id, -32600, "no protocol version");
    if (!versions.includes(asked)) return error(m.id, -32022, "Unsupported protocol version", { supported: versions, requested: asked });
    if (m.method === "server/discover") return result(m.id, { resultType: "complete", supportedVersions: versions, capabilities: { tools: {} }, instructions: "Be short.", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake", version: "9" } } });
    if (m.method === "tools/list") return listed(m.id, params, f);
    if (m.method === "tools/call") return call(m.id, params, { resultType: "complete" });
    return error(m.id, -32601, "Method not found");
  }
  if (m.method === "initialize") return result(m.id, { protocolVersion: f.speaks ?? LEGACY, capabilities: { tools: {} }, serverInfo: { name: "fake-old", version: "1" } });
  if (f.greeted === false) return error(m.id, f.code ?? -32602, "Received request before initialization was complete");
  if (m.method === "tools/list") return listed(m.id, params, f);
  if (m.method === "tools/call") return call(m.id, params, {});
  return error(m.id, -32601, "Method not found");
}

function listed(id, params, f) {
  const all = f.tools ?? TOOLS;
  const from = Number(params.cursor ?? 0);
  return result(id, { tools: all.slice(from, from + 1), ...(from + 1 < all.length ? { nextCursor: String(from + 1) } : {}) });
}

function main() {
  const f = JSON.parse(process.env.FAKE ?? "{}");
  const say = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  let greeted = false;
  let rest = "";
  if (f.noise) process.stdout.write("Fake server 1.0 is running on stdio\n\n[1,2]\n");
  if (f.complains) process.stderr.write(`${f.complains}\n`);
  if (f.exit !== undefined) return void process.exit(f.exit);
  // a grandchild that would outlive a server which is only told to end
  if (f.stubborn) setInterval(() => {}, 1000);
  setTimeout(() => {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop();
      for (const line of lines.filter(Boolean)) take(JSON.parse(line));
    });
  }, f.startMs ?? 0);

  function take(m) {
    process.stderr.write(`< ${JSON.stringify(m)}\n`);
    if (m.method === "initialize") greeted = true;
    else if (f.era === "legacy" && !greeted) {
      if (f.deaf) return;
      if (f.fragile) process.exit(3);
    }
    if (m.method === "tools/call" && m.params.name === "die") process.exit(1);
    if (m.method === "tools/call" && f.asksBack) {
      say({ jsonrpc: "2.0", id: "p", method: "ping" });
      say({ jsonrpc: "2.0", id: "s", method: "sampling/createMessage", params: {} });
      say({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
    }
    Promise.resolve(reply(m, { ...f, greeted })).then((r) => r && say(r));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
