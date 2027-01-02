// A client for the tools of outside services, over the Model Context Protocol (MCP).
//
// WHY (2026-12-23, asked for by the owner). Every worker that needed a service brought a connector of its own. There is
// a server for nearly every service now, and they all speak this protocol, so one client reaches them all.
//
// TWO ERAS. Since 2026-07-28 there is no handshake: every message carries its version. Before that a session was opened
// with `initialize`, and most servers still want it. An owner does not know which one a service runs, so it is found out:
// one question of today first, and a server that does not know it is greeted the old way.
//
// A CALL WITHOUT AN ANSWER is one of three things, and they decide what may be done next (`ToolFailure.kind`):
//   closed    it never left: no such server, no connection, or it does not let us in. Try later;
//   refused   the service read it and said no before doing anything. The same call would be refused again;
//   unknown   it was sent, and nothing came back. It may have happened, so nobody repeats it without looking.
// A fourth one never gets here: `forbidden`, the owner has not allowed this worker the tool (connections.ts).
import { spawn, type ChildProcess } from "node:child_process";
import type { IncomingHttpHeaders } from "node:http";
import { HttpFailure, askHttp, type HttpAnswer } from "./model-http.js";

const TODAY = "2026-07-28";
const EARLIER = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ME = { name: "stem-cell", version: "3" };

/** Longer than this is a file and not an answer. */
const MOST = 8 * 1024 * 1024;
/** What is kept of a server's own words, to say why it ended, and how much of that is said. */
const KEPT = 8000;
const WORDS = 600;
/** The line that names the error, because what stands below it is for whoever wrote the server. Without one, the last words. */
const reasonIn = (words: string): string => (words.match(/^[\w.]*(?:Error|Exception)\b.*$/gm)?.at(-1) ?? words.trim().slice(-WORDS)).slice(0, WORDS);

export type FailureKind = "closed" | "refused" | "unknown" | "forbidden";

export class ToolFailure extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    /** the service itself said when to come back */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ToolFailure";
  }
}

/** A program of this machine that speaks over its stdin and stdout. */
export interface StdioAddress {
  command: string;
  args?: string[];
  /** all it gets to see: nothing of this process's own environment goes along by itself */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** what the owner should know when it ends by itself: said after its own words */
  hint?: string;
}

export interface HttpAddress {
  url: string;
  headers?: Record<string, string>;
}

export interface McpTimes {
  /** until it is ready. A program that is fetched at its first start takes long */
  startMs?: number;
  /** how long the first question waits before the server is greeted the old way as well */
  probeMs?: number;
  callMs?: number;
  /** how long a program gets to end by itself, and then once more after it was told to */
  endMs?: number;
}

export interface OutsideTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** the service's own word about itself, and nobody checks it */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; [k: string]: unknown };
}

export interface ToolAnswer {
  text: string;
  /** the answer as data, where the service gave it so, or where its text is a list or an object in JSON */
  data?: unknown;
  /** the tool says that it did not work; `text` says why */
  isError?: true;
}

type Fields = Record<string, unknown>;
interface Rpc {
  id?: unknown;
  method?: string;
  result?: Fields;
  error?: { code?: number; message?: string; data?: unknown };
}

const isRecord = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const messagesIn = (v: unknown): Rpc[] => (Array.isArray(v) ? v : [v]).filter(isRecord);
const isAnswerTo = (m: Rpc, id: number): boolean => m.id === id && (m.result !== undefined || m.error !== undefined);
const after = (ms: number): Promise<undefined> => new Promise((done) => setTimeout(() => done(undefined), ms).unref());

/** What an older server may ask back. It is told that nobody is here, or it would wait. */
function answerBack(m: Rpc): Fields | undefined {
  if (m.method === undefined || m.id === undefined) return undefined;
  return { jsonrpc: "2.0", id: m.id, ...(m.method === "ping" ? { result: {} } : { error: { code: -32601, message: "This client only calls tools" } }) };
}

/** How a message gets to the server, and its answer back. Throws a `ToolFailure` when there is no answer. */
interface Line {
  ask(method: string, params: Fields, ms: number, headers?: Record<string, string>): Promise<Rpc>;
  tell(method: string, params: Fields): Promise<void>;
  /** the version an older server agreed to */
  agreed(version: string): void;
  close(): Promise<void>;
}

class Program implements Line {
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, { answered: (m: Rpc) => void; failed: (e: ToolFailure) => void }>();
  private last = 0;
  private parts: string[] = [];
  private size = 0;
  private words = "";
  private ended?: string;
  private readonly gone: Promise<void>;

  constructor(
    at: StdioAddress,
    private readonly label: string,
    private readonly endMs: number,
  ) {
    // its own process group, because `npx` and the like start the server as a child of theirs
    this.child = spawn(at.command, at.args ?? [], { stdio: "pipe", detached: true, env: { ...at.env }, ...(at.cwd ? { cwd: at.cwd } : {}) });
    this.child.stdin!.on("error", () => {});
    this.child.stdout!.setEncoding("utf8").on("data", (d: string) => this.read(d));
    this.child.stderr!.setEncoding("utf8").on("data", (d: string) => (this.words = (this.words + d).slice(-KEPT)));
    this.gone = new Promise((done) => {
      this.child.once("error", (e) => done(this.over(`could not be started: ${e.message}`, "closed")));
      this.child.once("close", (code, signal) => done(this.over([`ended (${signal ?? code})`, reasonIn(this.words)].filter(Boolean).join(": ") + (at.hint ? `. ${at.hint}` : ""))));
    });
  }

  private over(why: string, kind: FailureKind = "unknown"): void {
    this.ended ??= `${this.label} ${why}`;
    for (const w of this.waiting.values()) w.failed(new ToolFailure(this.ended, kind));
    this.waiting.clear();
  }

  private read(d: string): void {
    this.parts.push(d);
    this.size += d.length;
    if (this.size > MOST) {
      this.over(`answered with more than ${MOST / 1024 / 1024} MB`);
      this.kill("SIGKILL");
      return;
    }
    if (!d.includes("\n")) return;
    const lines = this.parts.join("").split("\n");
    this.parts = [lines.pop()!];
    this.size = this.parts[0]!.length;
    for (const line of lines) this.take(line);
  }

  private take(line: string): void {
    let said: unknown;
    try {
      said = JSON.parse(line);
    } catch {
      return; // a greeting for people, or a stray print
    }
    for (const m of messagesIn(said)) {
      const back = answerBack(m);
      if (back) this.write(back);
      else if (typeof m.id === "number" && isAnswerTo(m, m.id)) {
        this.waiting.get(m.id)?.answered(m);
        this.waiting.delete(m.id);
      }
    }
  }

  private write(message: Fields): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  ask(method: string, params: Fields, ms: number): Promise<Rpc> {
    if (this.ended !== undefined) return Promise.reject(new ToolFailure(this.ended, "closed"));
    const id = ++this.last;
    return new Promise((answered, failed) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        this.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "no answer in time" } });
        failed(new ToolFailure(`${this.label} gave no answer in ${ms} ms`, "unknown"));
      }, ms);
      const settled = <T>(tell: (v: T) => void) => (v: T): void => (clearTimeout(timer), tell(v));
      this.waiting.set(id, { answered: settled(answered), failed: settled(failed) });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async tell(method: string, params: Fields): Promise<void> {
    this.write({ jsonrpc: "2.0", method, params });
  }

  agreed(): void {}

  private kill(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.child.pid!, signal);
    } catch {
      /* gone already */
    }
  }

  /** Closing its input is how a server is asked to end. What it started itself may not hear that, so the group is told too. */
  async close(): Promise<void> {
    this.child.stdin!.end();
    await Promise.race([this.gone, after(this.endMs)]);
    this.kill("SIGTERM");
    await Promise.race([this.gone, after(this.endMs)]);
    this.kill("SIGKILL");
    await this.gone;
  }
}

/** The messages of a stream of server-sent events, as its pieces come in. A line that starts with a colon is no message. */
function eventReader(): (part: string) => Rpc[] {
  let parts: string[] = [];
  return (part) => {
    parts.push(part);
    if (!/[\r\n]/.test(part)) return [];
    const events = parts.join("").split(/\r\n\r\n|\n\n|\r\r/);
    parts = [events.pop()!];
    return events.flatMap((event) => {
      const data = event.split(/\r\n|\n|\r/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5));
      try {
        return data.length ? messagesIn(JSON.parse(data.join("\n"))) : [];
      } catch {
        return [];
      }
    });
  };
}

function askedToWait(h: IncomingHttpHeaders): number | undefined {
  const text = String(h["retry-after"] ?? "");
  const ms = Number(text) * 1000 || Date.parse(text) - Date.now();
  return ms > 0 ? ms : undefined;
}

const isStream = (h: IncomingHttpHeaders): boolean => /^text\/event-stream\b/i.test(h["content-type"] ?? "");

class Site implements Line {
  private last = 0;
  private session?: string;
  private version?: string;

  constructor(
    private readonly at: HttpAddress,
    private readonly label: string,
  ) {}

  private headers(more: Record<string, string> = {}): Record<string, string> {
    return { accept: "application/json, text/event-stream", ...this.at.headers, ...(this.version ? { "mcp-protocol-version": this.version } : {}), ...(this.session ? { "mcp-session-id": this.session } : {}), ...more };
  }

  /** What a status means when no message of the protocol came with it. */
  private refusal(r: HttpAnswer): ToolFailure {
    const said = (kind: FailureKind, why: string): ToolFailure => new ToolFailure(`${this.label}: ${why}`, kind, r.status === 429 || r.status === 503 ? askedToWait(r.headers) : undefined);
    const words = /<html|<!doctype/i.test(r.text) ? "it answered with a page for people" : r.text.trim().slice(0, 300);
    const { status } = r;
    if (status === 401 || status === 403) {
      const key = Object.keys(this.at.headers ?? {}).length > 0;
      return said("closed", `${this.at.url} ${key ? "does not take the key it was given" : "wants a key"} (${status})${words ? `: ${words}` : ""}`);
    }
    if (status >= 300 && status < 400) {
      // without what stands after the question mark: a key may stand there
      const to = URL.canParse(String(r.headers.location), this.at.url) ? new URL(String(r.headers.location), this.at.url) : undefined;
      return said("closed", `it moved to ${to ? to.origin + to.pathname : "another address"}, and a key is not sent there by itself. If that is right, change the url`);
    }
    if (status === 429) return said("closed", `too many questions for now (429)${words ? `: ${words}` : ""}`);
    if (status >= 200 && status < 300) return said("unknown", `no answer to the question (${status})${words ? `: ${words}` : ""}`);
    return said(status >= 400 && status < 500 && status !== 408 ? "refused" : "unknown", `${status}${words ? `: ${words}` : ""}`);
  }

  async ask(method: string, params: Fields, ms: number, headers: Record<string, string> = {}): Promise<Rpc> {
    const id = ++this.last;
    let found: Rpc | undefined;
    const look = (messages: Rpc[]): boolean => {
      for (const m of messages) {
        const back = answerBack(m);
        if (back) void this.post(back, ms).catch(() => {});
        else if (isAnswerTo(m, id) || (m.error && m.id == null)) found = m;
      }
      return found !== undefined;
    };
    const events = eventReader();
    let r: HttpAnswer;
    try {
      r = await this.post({ jsonrpc: "2.0", id, method, params }, ms, headers, (part, h) => isStream(h) && look(events(part)));
    } catch (e) {
      const { sent, cause, message } = e as HttpFailure;
      // the only signal it gets is the clock's, and the line says "AbortError" for it
      const late = ["AbortError", "TimeoutError"].includes((cause as Error).name);
      if (!sent) throw new ToolFailure(`${this.label} does not answer at ${this.at.url} (${late ? `no connection in ${ms} ms` : message})`, "closed");
      throw new ToolFailure(late ? `${this.label} gave no answer in ${ms} ms` : `${this.label}: the line broke before the answer came (${message})`, "unknown");
    }
    if (isStream(r.headers) && !found) throw new ToolFailure(`${this.label}: the answer ended before it was complete`, "unknown");
    if (!found) look(messagesIn(r.json));
    if (method === "initialize" && typeof r.headers["mcp-session-id"] === "string") this.session = r.headers["mcp-session-id"];
    if (!found) throw this.refusal(r);
    return found;
  }

  private post(message: Fields, ms: number, headers: Record<string, string> = {}, enough?: (part: string, h: IncomingHttpHeaders) => boolean): Promise<HttpAnswer> {
    return askHttp("POST", this.at.url, JSON.stringify(message), { signal: AbortSignal.timeout(ms), most: MOST, headers: this.headers(headers), ...(enough ? { enough } : {}) });
  }

  async tell(method: string, params: Fields): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }, 10_000).catch(() => {}); // nobody answers it, so there is nothing to learn
  }

  agreed(version: string): void {
    this.version = version;
  }

  async close(): Promise<void> {
    if (this.session) await askHttp("DELETE", this.at.url, undefined, { signal: AbortSignal.timeout(3000), headers: this.headers() }).catch(() => {});
  }
}

/** A value for a header: as it is, or in base64 where a header could not hold it. */
function headerValue(v: string): string {
  return /^[\x21-\x7e](?:[\x20-\x7e\t]*[\x21-\x7e])?$/.test(v) && !/^=\?base64\?.*\?=$/.test(v) ? v : `=?base64?${Buffer.from(v).toString("base64")}?=`;
}

/** Which arguments also travel as headers: where each stands, and what its header is called. Undefined = the tool says it in a way nobody can follow. */
function mirrored(schema: Fields): { path: string[]; header: string }[] | undefined {
  const out: { path: string[]; header: string }[] = [];
  let good = true;
  const walk = (at: unknown, path: string[] | undefined): void => {
    if (Array.isArray(at)) return at.forEach((x) => walk(x, undefined));
    if (!isRecord(at)) return;
    const header = at["x-mcp-header"];
    if (header !== undefined) {
      if (path?.length && typeof header === "string" && /^[\w!#$%&'*+.^`|~-]+$/.test(header) && ["string", "integer", "boolean"].includes(String(at.type))) out.push({ path, header });
      else good = false;
    }
    for (const [k, v] of Object.entries(at)) {
      if (k === "properties" && isRecord(v)) for (const [name, p] of Object.entries(v)) walk(p, path && [...path, name]);
      else walk(v, undefined);
    }
  };
  walk(schema, []);
  return good && new Set(out.map((o) => o.header.toLowerCase())).size === out.length ? out : undefined;
}

/** What the service calls its trouble, and what to make of it: these say that the message was read and not acted on. */
const READ_AND_REFUSED = [-32700, -32600, -32601, -32602, -32020, -32021, -32022, -32042];

function answerOf(result: Fields, label: string): ToolAnswer {
  if (result.resultType === "input_required") {
    const asks = Object.values(isRecord(result.inputRequests) ? result.inputRequests : {}).map((r) => (isRecord(r) && isRecord(r.params) ? r.params.message : undefined));
    throw new ToolFailure(`${label} asks something before it does this, and nobody is here to answer: ${asks.filter(Boolean).join("; ") || "it does not say what"}`, "refused");
  }
  if (result.resultType !== undefined && result.resultType !== "complete") throw new ToolFailure(`${label} answered with "${String(result.resultType)}", which is not known here`, "unknown");
  const lines = (Array.isArray(result.content) ? result.content : []).filter(isRecord).map((c) => {
    const inside = isRecord(c.resource) ? c.resource : {};
    return String(c.text ?? inside.text ?? c.uri ?? inside.uri ?? `[${String(c.mimeType ?? c.type)}]`);
  });
  const data = result.structuredContent ?? lines.slice(0, 1).map(asData)[0];
  return { text: lines.join("\n"), ...(data !== undefined ? { data } : {}), ...(result.isError === true ? { isError: true } : {}) };
}

/** Most tools put their data into the text. A bare word or a number stays a text. */
function asData(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export interface AboutServer {
  /** the version of the protocol that is spoken with it */
  version: string;
  name?: string;
  /** what it says about its own use. Words of a stranger: for a person to read, never for a worker to follow */
  instructions?: string;
}

export class McpClient {
  private listed?: OutsideTool[];

  private constructor(
    private readonly line: Line,
    private readonly label: string,
    readonly about: AboutServer,
    private readonly times: Required<McpTimes>,
    private readonly overHttp: boolean,
  ) {}

  /** Finds out how the server wants to be spoken to. Whatever goes wrong here, nothing was done yet: it is `closed`. */
  static async open(at: StdioAddress | HttpAddress, label: string, o: McpTimes = {}): Promise<McpClient> {
    const times = { startMs: 60_000, probeMs: 5000, callMs: 120_000, endMs: 2000, ...o };
    const start = (): Line => ("url" in at ? new Site(at, label) : new Program(at, label, times.endMs));
    let line = start();
    try {
      let about = await greet(line, times, "url" in at);
      if (about === OLD_WAY) {
        await line.close();
        about = await shakeHands((line = start()), times.startMs);
      }
      return new McpClient(line, label, about, times, "url" in at);
    } catch (e) {
      await line.close();
      if (!(e instanceof ToolFailure)) throw e;
      throw new ToolFailure(e.message, "closed", e.retryAfterMs);
    }
  }

  private get today(): boolean {
    return this.about.version === TODAY;
  }

  private ask(method: string, params: Fields, ms: number, headers: Record<string, string> = {}): Promise<Rpc> {
    return this.today ? this.line.ask(method, { ...params, _meta: META }, ms, { ...todaysHeaders(method), ...headers }) : this.line.ask(method, params, ms);
  }

  private async result(method: string, params: Fields, ms: number, headers?: Record<string, string>): Promise<Fields> {
    const { result, error } = await this.ask(method, params, ms, headers);
    if (result) return result;
    throw new ToolFailure(`${this.label}: ${error?.message ?? "no reason given"} (${error?.code})`, READ_AND_REFUSED.includes(error?.code ?? 0) ? "refused" : "unknown");
  }

  async tools(): Promise<OutsideTool[]> {
    const all: OutsideTool[] = [];
    let cursor: unknown;
    do {
      const page = await this.result("tools/list", cursor === undefined ? {} : { cursor }, this.times.startMs);
      for (const t of Array.isArray(page.tools) ? page.tools : []) if (isRecord(t) && typeof t.name === "string") all.push({ ...t, name: t.name, inputSchema: isRecord(t.inputSchema) ? t.inputSchema : {} } as OutsideTool);
      cursor = page.nextCursor;
    } while (cursor !== undefined && cursor !== null && all.length < 5000);
    return (this.listed = this.overHttp && this.today ? all.filter((t) => mirrored(t.inputSchema)) : all);
  }

  /** The arguments that the tool wants in the headers as well. To know them, its list has to be read first. */
  private async headersFor(tool: string, args: Fields): Promise<Record<string, string>> {
    const schema = (this.listed ?? (await this.tools())).find((t) => t.name === tool)?.inputSchema ?? {};
    const out: Record<string, string> = { "mcp-name": headerValue(tool) };
    for (const { path, header } of mirrored(schema) ?? []) {
      const v = path.reduce<unknown>((at, k) => (isRecord(at) ? at[k] : undefined), args);
      if (v !== undefined && v !== null) out[`mcp-param-${header.toLowerCase()}`] = headerValue(String(v));
    }
    return out;
  }

  async call(tool: string, args: Fields, ms = this.times.callMs): Promise<ToolAnswer> {
    const headers = this.overHttp && this.today ? await this.headersFor(tool, args) : undefined;
    return answerOf(await this.result("tools/call", { name: tool, arguments: args }, ms, headers), this.label);
  }

  close(): Promise<void> {
    return this.line.close();
  }
}

const META = { "io.modelcontextprotocol/protocolVersion": TODAY, "io.modelcontextprotocol/clientInfo": ME, "io.modelcontextprotocol/clientCapabilities": {} };
const todaysHeaders = (method: string): Record<string, string> => ({ "mcp-protocol-version": TODAY, "mcp-method": method });

function named(v: unknown): Pick<AboutServer, "name"> {
  return isRecord(v) && typeof v.name === "string" ? { name: `${v.name}${typeof v.version === "string" ? ` ${v.version}` : ""}`.slice(0, 100) } : {};
}
const told = (v: unknown): Pick<AboutServer, "instructions"> => (typeof v === "string" && v.trim() ? { instructions: v } : {});

/** Does this answer to today's question come from a server of today? Undefined = it is an older one. */
function ofToday(r: Rpc): AboutServer | undefined {
  const { result, error } = r;
  const offered = result?.supportedVersions ?? (error?.code === -32022 && isRecord(error.data) ? error.data.supported : undefined);
  if (!Array.isArray(offered)) return undefined;
  if (offered.includes(TODAY)) return { version: TODAY, ...named(isRecord(result?._meta) ? result._meta["io.modelcontextprotocol/serverInfo"] : undefined), ...told(result?.instructions) };
  if (offered.some((v) => EARLIER.includes(String(v)))) return undefined;
  throw notOurs(offered.join(", "));
}

const notOurs = (version: string): ToolFailure => new ToolFailure(`it speaks version ${version} of the protocol, and this release knows ${[TODAY, ...EARLIER].join(", ")}`, "closed");

/** The greeting of the older protocol. */
async function shakeHands(line: Line, ms: number): Promise<AboutServer> {
  const { result, error } = await line.ask("initialize", { protocolVersion: EARLIER[0], capabilities: {}, clientInfo: ME }, ms);
  if (!result) throw new ToolFailure(`it does not take the greeting: ${error?.message ?? "no reason given"} (${error?.code})`, "closed");
  const version = String(result.protocolVersion);
  if (!EARLIER.includes(version)) throw notOurs(version);
  line.agreed(version);
  await line.tell("notifications/initialized", {});
  return { version, ...named(result.serverInfo), ...told(result.instructions) };
}

/** The program ended before it could be greeted. It has to be started again, and then only asked what it knows. */
const OLD_WAY = "start it again, the old way";

async function greet(line: Line, t: Required<McpTimes>, overHttp: boolean): Promise<AboutServer | typeof OLD_WAY> {
  const first = line.ask("server/discover", { _meta: META }, t.startMs, todaysHeaders("server/discover"));
  if (overHttp) {
    try {
      return ofToday(await first) ?? (await shakeHands(line, t.startMs));
    } catch (e) {
      // An older server may answer today's question with any status and any words. If the greeting fails as well, what
      // it says to that is the better reason.
      if (!(e instanceof ToolFailure) || e.kind === "closed") throw e;
      return await shakeHands(line, t.startMs).catch((x: unknown) => {
        throw x instanceof ToolFailure && x.kind !== "closed" ? new ToolFailure(`${x.message} — so this is no MCP server, or one in trouble`, "closed") : x;
      });
    }
  }
  // A program that is silent may be an older one, or still starting. So it is greeted the old way as well, and whichever
  // of the two it knows, it answers.
  const heard = first.then((r) => ({ r }), (e: unknown) => ({ e }));
  const early = await Promise.race([heard, after(t.probeMs)]);
  if (early && "r" in early) return ofToday(early.r) ?? (await shakeHands(line, t.startMs));
  // not started at all, or ended by a question that it did not know
  if (early) return early.e instanceof ToolFailure && early.e.kind === "unknown" ? OLD_WAY : Promise.reject(early.e);
  try {
    return await shakeHands(line, t.startMs);
  } catch (e) {
    const late = await heard;
    const about = "r" in late ? ofToday(late.r) : undefined;
    if (about) return about;
    throw e;
  }
}
