// One client for the tools of any outside service (2026-12-23).
//
// There are servers of two eras, and an owner does not know which one a service runs. And a call that brought no answer
// is one of three things: it never left, it was refused, or nobody knows. Only the last one must not be repeated.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpClient, ToolFailure, type McpTimes, type StdioAddress } from "../src/index.js";
import { reply } from "./fake/mcp-server.mjs";

type Fake = Record<string, unknown>;
type Message = { id?: number; method: string; params: Record<string, unknown> & { _meta?: Record<string, unknown>; name?: string } };

const SERVER = fileURLToPath(new URL("fake/mcp-server.mjs", import.meta.url));
const V = "io.modelcontextprotocol/protocolVersion";
const program = (f: Fake): StdioAddress => ({ command: process.execPath, args: [SERVER], env: { PATH: process.env.PATH, FAKE: JSON.stringify(f) } });

/** Opened, and closed after the test whatever happens in it. What the server read is what it wrote to stderr. */
async function open(t: TestContext, f: Fake, times: McpTimes = {}): Promise<{ c: McpClient; read: () => Message[] }> {
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  const log = join(dir, "read");
  const c = await McpClient.open({ command: "sh", args: ["-c", `exec "$0" "$1" 2>"$2"`, process.execPath, SERVER, log], env: program(f).env! }, "fake", times);
  t.after(async () => {
    await c.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { c, read: () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("< ")).map((l) => JSON.parse(l.slice(2)) as Message) };
}

async function failure(p: Promise<unknown>): Promise<ToolFailure> {
  const e = await p.then(() => assert.fail("it answered"), (x: unknown) => x);
  assert.ok(e instanceof ToolFailure, String(e));
  return e;
}

test("a server of today is asked one question first, and every message says who asks and in which version", async (t) => {
  const { c, read } = await open(t, {});
  assert.deepEqual(c.about, { version: "2026-07-28", name: "fake 9", instructions: "Be short." });
  assert.deepEqual((await c.tools()).map((x) => x.name), ["send", "find"], "every page of the list");
  assert.deepEqual(await c.call("send", { to: "Anna", text: "Hello — Привет" }), { text: "sent to Anna", data: { id: 7, args: { to: "Anna", text: "Hello — Привет" } } });
  const said = read();
  assert.deepEqual(said.map((m) => m.method), ["server/discover", "tools/list", "tools/list", "tools/call"]);
  for (const m of said) {
    assert.equal(m.params._meta![V], "2026-07-28");
    assert.deepEqual(m.params._meta!["io.modelcontextprotocol/clientCapabilities"], {}, "it promises nothing, so it is asked for nothing");
  }
});

test("an older server gets the handshake it knows, whatever it says to the first question", async (t) => {
  for (const code of [-32601, -32602, -32000]) {
    const { c, read } = await open(t, { era: "legacy", code });
    assert.deepEqual(c.about, { version: "2025-06-18", name: "fake-old 1" });
    assert.equal((await c.call("send", { to: "Anna", text: "x" })).text, "sent to Anna");
    const said = read();
    assert.deepEqual(said.map((m) => m.method), ["server/discover", "initialize", "notifications/initialized", "tools/call"]);
    assert.equal(said[1]!.params.protocolVersion, "2025-11-25");
    assert.equal(said[3]!.params._meta, undefined);
  }
});

test("a server that is silent, or dies of a question it does not know, is an older one too", async (t) => {
  const deaf = await open(t, { era: "legacy", deaf: true }, { probeMs: 100 });
  assert.equal((await deaf.c.call("send", { to: "a", text: "x" })).text, "sent to a");
  const fragile = await open(t, { era: "legacy", fragile: true });
  assert.equal((await fragile.c.call("send", { to: "b", text: "x" })).text, "sent to b");
  assert.deepEqual(fragile.read().map((m) => m.method), ["initialize", "notifications/initialized", "tools/call"], "started again, and greeted the old way");
});

test("a slow start is not silence: a server of today stays one", async (t) => {
  const { c } = await open(t, { startMs: 500 }, { probeMs: 50 });
  assert.equal(c.about.version, "2026-07-28");
  assert.equal((await c.call("send", { to: "a", text: "x" })).text, "sent to a");
});

test("an answer is its text and its data, and a picture is only named", async (t) => {
  const { c } = await open(t, {});
  assert.deepEqual(await c.call("find", { q: "x" }), { text: '[{"title":"one"}]\n[image/png]\nfile:///a.txt', data: [{ title: "one" }] });
  assert.deepEqual(await c.call("no", {}), { text: "the mailbox is full", isError: true });
});

test("noise on the line is not an answer, and a server that asks back is told that nobody is here", async (t) => {
  const { c, read } = await open(t, { era: "legacy", noise: true, asksBack: true });
  assert.equal((await c.call("send", { to: "a", text: "x" })).text, "sent to a");
  await c.tools();
  const said = read().slice(4) as unknown as { id: string; result?: unknown; error?: { code: number } }[];
  assert.deepEqual([said[0]!.id, said[0]!.result, said[1]!.id, said[1]!.error?.code], ["p", {}, "s", -32601]);
});

test("a call that brought no answer says which of three things happened", async (t) => {
  const kind = async (f: Fake, tool: string, why: RegExp, times: McpTimes = {}): Promise<string> => {
    const { c } = await open(t, f, times);
    const e = await failure(c.call(tool, {}));
    assert.match(e.message, why);
    return e.kind;
  };
  assert.deepEqual(
    await Promise.all([
      kind({}, "nothing", /Unknown tool: nothing/),
      kind({}, "asks", /Which account\?/),
      kind({}, "trouble", /something broke inside/),
      kind({}, "die", /ended/),
      kind({}, "silence", /300 ms/, { callMs: 300 }),
      kind({}, "big", /8 MB/),
    ]),
    ["refused", "refused", "unknown", "unknown", "unknown", "unknown"],
  );
});

test("a server given up on is told, so that it can stop", async (t) => {
  const { c, read } = await open(t, {}, { callMs: 100 });
  await failure(c.call("silence", {}));
  await c.tools();
  const [asked, cancelled] = read().slice(1);
  assert.equal(cancelled!.method, "notifications/cancelled");
  assert.equal(cancelled!.params.requestId, asked!.id);
});

test("a server that cannot be reached is closed, in its own words", async () => {
  const none = await failure(McpClient.open({ command: "/nowhere/server" }, "calendar"));
  assert.equal(none.kind, "closed");
  assert.match(none.message, /calendar.*\/nowhere\/server/);
  const ends = await failure(McpClient.open(program({ exit: 1, complains: "GITHUB_TOKEN is not set" }), "github"));
  assert.equal(ends.kind, "closed");
  assert.match(ends.message, /github.*GITHUB_TOKEN is not set/);
  // the last words of node and python are about themselves
  const lost = await failure(McpClient.open({ command: process.execPath, args: ["/nowhere/server.js"], env: {}, hint: "It is not here" }, "notes"));
  assert.equal(lost.message, "notes ended (1): Error: Cannot find module '/nowhere/server.js'. It is not here");
  const old = await failure(McpClient.open(program({ era: "legacy", speaks: "1999-01-01" }), "x"));
  assert.deepEqual([old.kind, /1999-01-01/.test(old.message)], ["closed", true]);
  const other = await failure(McpClient.open(program({ versions: ["2030-01-01"] }), "x"));
  assert.deepEqual([other.kind, /2030-01-01/.test(other.message)], ["closed", true]);
});

/** Dead, also when nobody has collected the body: the first process of a small container does not do that (clean room, 2026-12-23). */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return process.platform === "linux" && /\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

test("a closed server is gone, with everything it had started", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  const pids = join(dir, "pids");
  // like npx: a program that starts the server, and the server does not end by itself
  const c = await McpClient.open({ command: "sh", args: ["-c", `sleep 60 & echo $! > ${pids}; "$0" "$1"; true`, process.execPath, SERVER], env: { ...program({ stubborn: true }).env } }, "x", { endMs: 100 });
  const pid = Number(readFileSync(pids, "utf8"));
  assert.equal(gone(pid), false);
  await c.close();
  // It is killed, and on a busy machine it still takes some milliseconds to die (2026-12-24: 9 of 1396 did, 5 ms at most).
  for (let i = 0; i < 40 && !gone(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(gone(pid), "nothing of it is left");
  rmSync(dir, { recursive: true, force: true });
});

// ── over HTTP ────────────────────────────────────────────────────────────────

interface Asked { method: string; headers: IncomingHttpHeaders; body: Message }

/** `other` may answer by itself; otherwise the fake server does. */
async function site(t: TestContext, f: Fake & { stream?: boolean; session?: string }, other?: (a: Asked, res: ServerResponse) => boolean): Promise<{ url: string; asked: Asked[] }> {
  const asked: Asked[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8").on("data", (d: string) => (text += d));
    req.on("end", () => {
      const a: Asked = { method: req.method!, headers: req.headers, body: (text ? JSON.parse(text) : {}) as Message };
      asked.push(a);
      if (other?.(a, res)) return;
      if (a.body.id === undefined) return void res.writeHead(202).end();
      const said = reply(a.body, { ...f, greeted: !f.session || req.headers["mcp-session-id"] === f.session }) as { error?: { code: number } } | undefined;
      if (!said) return;
      const headers = f.session && a.body.method === "initialize" ? { "mcp-session-id": f.session } : {};
      if (f.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", ...headers });
        res.write(`: hello\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`);
        const line = `id: 1\r\nevent: message\r\ndata: ${JSON.stringify(said)}\r\n\r\n`;
        res.write(line.slice(0, 40));
        setTimeout(() => res.write(line.slice(40)), 20); // and it stays open: a client must not wait for the end
        return;
      }
      res.writeHead(said.error ? (said.error.code === -32601 ? 404 : 400) : 200, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(said));
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, asked };
}

test("over HTTP every message says in its headers what is in it", async (t) => {
  const tools = [{ name: "où", inputSchema: { type: "object", properties: { place: { type: "string", "x-mcp-header": "Place" }, deep: { type: "object", properties: { n: { type: "integer", "x-mcp-header": "N" } } }, none: { type: "string", "x-mcp-header": "None" } } } }, { name: "broken", inputSchema: { type: "object", properties: { x: { type: "number", "x-mcp-header": "X" } } } }];
  const s = await site(t, { tools });
  const c = await McpClient.open({ url: s.url, headers: { authorization: "Bearer key" } }, "fake");
  assert.deepEqual((await c.tools()).map((x) => x.name), ["où"], "a tool whose headers nobody can write is left out");
  const e = await failure(c.call("où", { place: " Rīga ", deep: { n: 42 }, none: null }));
  assert.match(e.message, /Unknown tool/);
  const { headers } = s.asked.at(-1)!;
  assert.equal(headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(headers["mcp-method"], "tools/call");
  assert.equal(headers["mcp-name"], `=?base64?${Buffer.from("où").toString("base64")}?=`);
  assert.equal(headers["mcp-param-place"], `=?base64?${Buffer.from(" Rīga ").toString("base64")}?=`);
  assert.equal(headers["mcp-param-n"], "42");
  assert.equal(headers["mcp-param-none"], undefined);
  assert.equal(headers.accept, "application/json, text/event-stream");
  assert.equal(headers.authorization, "Bearer key");
  await c.close();
});

test("an answer may come as a stream, in pieces, and nobody waits for the end of it", async (t) => {
  const s = await site(t, { stream: true });
  const c = await McpClient.open({ url: s.url }, "fake");
  assert.equal((await c.call("send", { to: "Anna", text: "x" })).text, "sent to Anna");
  await c.close();
});

test("an older server over HTTP: its session is kept, sent along and ended", async (t) => {
  for (const stream of [false, true]) {
    const s = await site(t, { era: "legacy", session: "s-1", stream });
    const c = await McpClient.open({ url: s.url }, "fake");
    assert.equal((await c.call("send", { to: "Anna", text: "x" })).text, "sent to Anna");
    await c.close();
    assert.deepEqual(s.asked.map((a) => [a.method, a.body.method, a.headers["mcp-session-id"], a.headers["mcp-protocol-version"]]), [
      ["POST", "server/discover", undefined, "2026-07-28"],
      ["POST", "initialize", undefined, undefined],
      ["POST", "notifications/initialized", "s-1", "2025-06-18"],
      ["POST", "tools/call", "s-1", "2025-06-18"],
      ["DELETE", undefined, "s-1", "2025-06-18"],
    ]);
  }
});

test("over HTTP too: closed, refused and unknown are three different things", async (t) => {
  /** the service answers the greeting, and this to the call */
  const kind = async (say: (res: ServerResponse) => void, why: RegExp): Promise<[string, number | undefined]> => {
    const s = await site(t, {}, (a, res) => a.body.method === "tools/call" && (say(res), true));
    const e = await failure(McpClient.open({ url: s.url }, "fake").then((c) => c.call("send", { to: "a", text: "x" })));
    assert.match(e.message, why);
    return [e.kind, e.retryAfterMs];
  };
  const status = (n: number, body = "", headers: Record<string, string> = {}) => (res: ServerResponse): void => void res.writeHead(n, headers).end(body);
  assert.deepEqual(await kind(status(401), /401/), ["closed", undefined]);
  assert.deepEqual(await kind(status(429, "slow down", { "retry-after": "90" }), /slow down/), ["closed", 90_000]);
  assert.deepEqual(await kind(status(400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32020, message: "Header mismatch" } })), /Header mismatch/), ["refused", undefined]);
  assert.deepEqual(await kind(status(422, "text is missing"), /text is missing/), ["refused", undefined]);
  assert.deepEqual(await kind(status(500, "oops"), /500.*oops/), ["unknown", undefined]);
  assert.deepEqual(await kind(status(200, "<html>hello</html>", { "content-type": "text/html" }), /no answer/), ["unknown", undefined]);
  assert.deepEqual(await kind((res) => res.destroy(), /broke/), ["unknown", undefined]);
  assert.deepEqual(await kind((res) => void res.writeHead(200, { "content-type": "text/event-stream" }).end(": bye\n\n"), /ended/), ["unknown", undefined]);
  const slow = await site(t, {}, (b) => b.body.method === "tools/call");
  const late = await failure(McpClient.open({ url: slow.url }, "fake").then((c) => c.call("send", {}, 300)));
  assert.deepEqual([late.kind, late.message], ["unknown", "fake gave no answer in 300 ms"], "too slow is not a broken line");
});

test("an address that is no server of tools says what is wrong with it", async (t) => {
  const why = async (url: string, headers = {}): Promise<string> => {
    const e = await failure(McpClient.open({ url, headers }, "fake"));
    assert.equal(e.kind, "closed", e.message);
    return e.message;
  };
  assert.match(await why("http://127.0.0.1:1/mcp"), /127\.0\.0\.1:1/);
  const says = async (n: number, body = "", headers: Record<string, string> = {}): Promise<string> => (await site(t, {}, (_, res) => (res.writeHead(n, headers).end(body), true))).url;
  assert.match(await why(await says(200, "<html>a page</html>")), /no MCP server/);
  assert.match(await why(await says(404, "nothing here")), /404: nothing here.*no MCP server/);
  assert.match(await why(await says(401)), /wants a key/);
  assert.match(await why(await says(401), { authorization: "Bearer x" }), /does not take the key/);
  assert.match(await why(await says(301, "", { location: "https://elsewhere.example/mcp?key=abc" })), /https:\/\/elsewhere\.example\/mcp(?!\?)/);
  assert.match(await why(await says(503, "down for repairs")), /503.*down for repairs/);
});
