// The outside services this machine is connected to: one file of its owner, out/config/connections.json.
//
// WHY (2026-12-23, asked for by the owner). A worker that writes a letter should not bring its own way to the post, and
// ten workers should not hold the key of one mailbox. So the services stand in one list, each with a server that speaks
// MCP (mcp-client.ts), and a worker's step only names a tool.
//
//   · Nothing is allowed by itself. A service that is connected offers its tools to nobody until the owner has named the
//     tool, and for whom: "any" = every worker whose manifest names it, and beside it workers by name.
//   · A key stands in .env, and here only its name: "Bearer ${GITHUB_TOKEN}". A worker never sees it. Where a service
//     says it back, in an answer or in an error, the name is put in its place.
//   · The shape is the one that every MCP client uses, so what a service has on its own page can be pasted.
import { isNear } from "./model-http.js";
import { McpClient, ToolFailure, type HttpAddress, type McpTimes, type StdioAddress, type ToolAnswer } from "./mcp-client.js";
import type { ToolCall, ToolsPort } from "./ports.js";
import { loadJson } from "./store.js";

export interface Connection {
  /** a program of this machine … */
  command?: string;
  args?: string[];
  /** its variables; a value may name one of .env: "${GITHUB_TOKEN}" */
  env?: Record<string, string>;
  /** … or a service somewhere, with what it wants in the headers */
  url?: string;
  headers?: Record<string, string>;
  /** which tools may be called, and by which workers: "any" = every one whose manifest names the tool, alone or in the list */
  tools: Record<string, "any" | string[]>;
  timeout_ms?: number;
  /** folders of the owner's that this program may read, and may change. In the jail it sees no other one */
  reads?: string[];
  writes?: string[];
  /** false = this program runs outside the jail although the machine wants one, because it needs what the jail hides (docker) */
  jail?: false;
}

export interface ConnectionsFile {
  servers: Record<string, Connection>;
}

const NAME = /^[\w.-]{1,60}$/;
const TAKES = new Set(["command", "args", "env", "url", "headers", "tools", "timeout_ms", "reads", "writes", "jail"]);
/** What other clients keep in the same place. It means nothing here and does no harm. */
const OTHERS = new Set(["type", "transport", "disabled", "autoApprove", "alwaysAllow", "description", "enabled"]);
const NAMED = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** No worker may have this name (cell/src/manifest.ts). */
export const ANYBODY = "any";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTexts = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every((x) => typeof x === "string");
const SAYS_SECRET = /authorization|(?:^|[_-])(?:api[_-]?key|key|token|secret|password|passwd|pwd|session[_-]?string|credential)s?(?:[_-]|$)/i;

function parseTools(raw: unknown, no: (why: string) => Error): Connection["tools"] {
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw no('tools says who may call what, like {"send_message": ["courier"], "search": "any"}');
  for (const [tool, who] of Object.entries(raw)) {
    if (who !== "any" && !(Array.isArray(who) && who.every((w) => typeof w === "string"))) throw no(`tools.${tool} must be "any" (every worker whose manifest names it) or a list of workers`);
  }
  return raw as Connection["tools"];
}

/** A key that stands in this file would be read by every worker, and pasted along with it. */
function keysAreNamed(kind: "env" | "headers", values: Record<string, string>, server: string, no: (why: string) => Error): void {
  for (const [k, v] of Object.entries(values)) {
    if (!SAYS_SECRET.test(k) || !v.trim() || v.includes("${")) continue;
    const name = kind === "env" ? k : `${server.toUpperCase().replace(/\W/g, "_")}_KEY`;
    const as = v.replace(/^(\w+ )?.*$/s, (_, scheme: string | undefined) => `${scheme ?? ""}\${${name}}`);
    throw no(`${kind}.${k} holds a key. Write "${as}" here, and the key itself into .env: stem-cell secret ${name}`);
  }
}

function parseOne(name: string, raw: unknown, where: string): Connection {
  const no = (why: string): Error => new Error(`${where}: ${name}: ${why}`);
  if (!NAME.test(name)) throw new Error(`${where}: ${JSON.stringify(name)} cannot be a name: letters, digits and . _ - only`);
  if (!isRecord(raw)) throw no('this is not a connection, like {"command": "npx", "args": ["-y", "some-server@1.2.3"]}');
  if (raw.type === "sse" || raw.transport === "sse") throw no("sse is the older way to speak over HTTP, and it is not spoken here. Most services have a newer address, often the same with /mcp at the end");
  for (const k of Object.keys(raw)) if (!TAKES.has(k) && !OTHERS.has(k)) throw no(`"${k}" is not known here: a connection takes ${[...TAKES].join(", ")}`);
  const { command, args, env, url, headers, timeout_ms, jail } = raw;
  if ((typeof command === "string") === (typeof url === "string")) throw no("it needs one of the two: command (a program of this machine) or url (a service)");
  const out: Connection = { tools: parseTools(raw.tools, no) };
  if (typeof url === "string") {
    const at = URL.canParse(url.replace(NAMED, "x")) ? new URL(url.replace(NAMED, "x")) : undefined;
    if (!at || !/^https?:$/.test(at.protocol)) throw no(`url: ${JSON.stringify(url)} is not an address, like https://api.example.com/mcp`);
    if (headers !== undefined && !isTexts(headers)) throw no("headers must be texts by name");
    keysAreNamed("headers", headers ?? {}, name, no);
    if (at.protocol === "http:" && !isNear(at.hostname) && /\$\{/.test(JSON.stringify([url, headers]))) throw no("a key would travel there for everybody to read. Use https");
    Object.assign(out, { url, ...(headers ? { headers } : {}) });
  } else {
    if (args !== undefined && !(Array.isArray(args) && args.every((a) => typeof a === "string"))) throw no("args must be a list of texts");
    if (args?.some((a) => (a as string).search(NAMED) >= 0)) throw no("args: a key there is seen by everybody who lists the programs of this machine. Give it in env");
    if (env !== undefined && !isTexts(env)) throw no("env must be texts by name");
    keysAreNamed("env", env ?? {}, name, no);
    Object.assign(out, { command, ...(args ? { args } : {}), ...(env ? { env } : {}) });
  }
  if (timeout_ms !== undefined) {
    if (!(typeof timeout_ms === "number" && timeout_ms > 0)) throw no("timeout_ms must be a number above zero");
    out.timeout_ms = timeout_ms;
  }
  for (const key of ["reads", "writes"] as const) {
    const folders = raw[key];
    if (folders === undefined) continue;
    if (!(Array.isArray(folders) && folders.every((f) => typeof f === "string" && /^(\/|~\/)/.test(f)))) throw no(`${key} must be a list of folders, each with its whole path or beginning with ~/`);
    out[key] = folders as string[];
  }
  if (jail !== undefined) {
    if (jail !== false) throw no("jail can only be false: this program runs outside the jail, and the machine's own setting decides about the rest");
    out.jail = false;
  }
  return out;
}

/** Strict, because a typo here is a door that stands open, or a letter that is never sent. */
export function parseConnections(raw: unknown, where: string): ConnectionsFile {
  if (!isRecord(raw)) throw new Error(`${where}: this is not a list of connections, like {"servers": {"calendar": {"command": "…"}}}`);
  const servers = raw.servers ?? raw.mcpServers ?? {};
  if (!isRecord(servers)) throw new Error(`${where}: servers must be connections by name`);
  return { servers: Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, parseOne(name, entry, where)])) };
}

/** The list as it stands on the disk; no file is an empty list. */
export function readConnections(path: string): ConnectionsFile {
  let raw: unknown;
  try {
    raw = loadJson<unknown>(path, {});
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`, { cause: e });
  }
  return parseConnections(raw, path);
}

/** The variables of .env that a connection names. */
export const variablesOf = (c: Connection): string[] => [...new Set([...JSON.stringify([c.url, c.headers, c.env]).matchAll(NAMED)].map((m) => m[1]!))];

/** What a program needs to start at all. It gets this, what its entry names, and nothing else of this process. */
const BASICS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "TZ", "TMPDIR"];

type Env = Record<string, string | undefined>;

export interface ConnectionsOptions {
  /** the list cannot be read: nothing of it may be called, and this is what everybody who tries is told */
  problem?: string;
  env?: Env;
  times?: McpTimes;
  idleMs?: number;
  /** the last word about how a program is started: the jail puts itself around it here */
  start?: (name: string, at: StdioAddress, c: Connection) => StdioAddress;
}

/** A server that nobody has asked for this long is let go. */
const IDLE_MS = 60_000;

/** One started server. All workers of this process share it, so one call's trouble must not cut off another's. */
interface Open {
  client: Promise<McpClient>;
  /** calls that wait for their answer */
  busy: number;
  idle?: NodeJS.Timeout;
}

export class Connections implements ToolsPort {
  private readonly open = new Map<string, Open>();
  private readonly env: Env;

  constructor(
    private readonly file: ConnectionsFile,
    private readonly o: ConnectionsOptions = {},
  ) {
    this.env = o.env ?? process.env;
  }

  /** why the list cannot be read */
  get problem(): string | undefined {
    return this.o.problem;
  }

  names(): string[] {
    return Object.keys(this.file.servers);
  }

  entry(name: string): Connection | undefined {
    return Object.hasOwn(this.file.servers, name) ? this.file.servers[name] : undefined;
  }

  /** Every variable of .env that this list names. No worker has a use for them. */
  variables(): string[] {
    return [...new Set(Object.values(this.file.servers).flatMap(variablesOf))];
  }

  /** The variables it names and nobody has set. */
  unset(name: string): string[] {
    const c = this.entry(name);
    return c ? variablesOf(c).filter((v) => !this.env[v]) : [];
  }

  /** Why this worker may not call it, in words for the owner; undefined = it may. */
  whyNot({ cell, server, tool, named }: Omit<ToolCall, "args">): string | undefined {
    if (this.o.problem !== undefined) return this.o.problem;
    const c = this.entry(server);
    if (!c) return `"${server}" is not connected on this machine: stem-cell connect`;
    const allow = `stem-cell connect allow ${server} ${tool} --worker ${cell}`;
    const who = Object.hasOwn(c.tools, tool) ? c.tools[tool] : undefined;
    if (who === undefined) return `the tool ${tool} of "${server}" is not allowed here. To allow it: ${allow}`;
    const list = [who].flat();
    if (cell === ANYBODY || !(list.includes(cell) || (named && list.includes(ANYBODY)))) return `${cell} may not call ${tool} of "${server}". To allow it: ${allow}`;
    const [missing] = this.unset(server);
    return missing && `${missing} is not set, and "${server}" needs it: stem-cell secret ${missing}`;
  }

  /** What the name stands for never leaves here, wherever a service puts it. */
  private hide(c: Connection, text: string): string {
    return variablesOf(c).reduce((t, v) => (this.env[v] && this.env[v].length >= 4 ? t.replaceAll(this.env[v], `[${v}]`) : t), text);
  }

  private address(name: string, c: Connection): StdioAddress | HttpAddress {
    const filled = (v: string): string => v.replace(NAMED, (_, n: string) => this.env[n] ?? "");
    const all = (vs: Record<string, string> = {}): Record<string, string> => Object.fromEntries(Object.entries(vs).map(([k, v]) => [k, filled(v)]));
    if (c.url !== undefined) return { url: filled(c.url), headers: all(c.headers) };
    const basics = Object.fromEntries(BASICS.flatMap((k) => (this.env[k] === undefined ? [] : [[k, this.env[k]]])));
    const at = { command: c.command!, args: c.args ?? [], env: { ...basics, ...all(c.env) } };
    return this.o.start?.(name, at, c) ?? at;
  }

  /** Something said to a server of the list, which is started when it is not there. By name and with no question of permission: the owner's own commands come this way. */
  async with<T>(name: string, say: (client: McpClient) => Promise<T>): Promise<T> {
    const c = this.entry(name);
    if (!c) throw new ToolFailure(`"${name}" is not connected on this machine`, "closed");
    const there = this.open.get(name);
    const it = there ?? this.start(name, c);
    clearTimeout(it.idle);
    it.busy++;
    try {
      return await say(await it.client);
    } catch (e) {
      // the service answered, so there is nothing wrong with the line
      if (!(e instanceof ToolFailure) || e.kind === "refused") throw e;
      this.forget(name, it);
      // It has worked before, and has ended or forgotten us since. Nothing was sent, so once more from the start.
      if (there && e.kind === "closed") return await this.with(name, say);
      throw e;
    } finally {
      it.busy--;
      if (!it.busy) this.rest(name, it);
    }
  }

  private start(name: string, c: Connection): Open {
    // the way there may fail before anybody is asked: no jail on a machine that wants one
    const client = (async () => McpClient.open(this.address(name, c), name, { ...this.o.times, ...(c.timeout_ms ? { callMs: c.timeout_ms } : {}) }))();
    client.catch(() => {}); // said to whoever waits for it
    const it = { client, busy: 0 };
    this.open.set(name, it);
    return it;
  }

  /** The next call starts another one. This one ends when the last of its calls has its answer. */
  private forget(name: string, it: Open): void {
    if (this.open.get(name) === it) this.open.delete(name);
  }

  private rest(name: string, it: Open): void {
    if (this.open.get(name) !== it) return void this.end(it);
    it.idle = setTimeout(() => {
      this.forget(name, it);
      void this.end(it);
    }, this.o.idleMs ?? IDLE_MS).unref();
  }

  private async end(it: Open): Promise<void> {
    clearTimeout(it.idle);
    await it.client.then((c) => c.close()).catch(() => {});
  }

  async call(call: ToolCall): Promise<ToolAnswer> {
    const no = this.whyNot(call);
    if (no !== undefined) throw new ToolFailure(no, "forbidden");
    const c = this.entry(call.server)!;
    try {
      const said = await this.with(call.server, (client) => client.call(call.tool, call.args));
      return JSON.parse(this.hide(c, JSON.stringify(said))) as ToolAnswer;
    } catch (e) {
      if (!(e instanceof ToolFailure)) throw e;
      throw new ToolFailure(this.hide(c, e.message), e.kind, e.retryAfterMs);
    }
  }

  /** How many servers are open. For a test. */
  running(): number {
    return this.open.size;
  }

  async close(): Promise<void> {
    const all = [...this.open.values()];
    this.open.clear();
    await Promise.all(all.map((it) => this.end(it)));
  }
}
