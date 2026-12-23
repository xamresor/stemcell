// The outside services of this machine: one file of the owner's, and nothing is allowed that does not stand in it
// (2026-12-23).
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Connections, ToolFailure, parseConnections, type ConnectionsFile, type ToolCall } from "../src/index.js";

const SERVER = fileURLToPath(new URL("fake/mcp-server.mjs", import.meta.url));
const FILE = "connections.json";
/** What an owner pastes from the page of a service: the shape is the one every MCP client uses. */
const fake = (f: Record<string, unknown> = {}): Record<string, unknown> => ({ command: process.execPath, args: [SERVER], env: { FAKE: JSON.stringify(f) }, tools: { send: ["courier"], find: "any" } });

const call = (over: Partial<ToolCall> = {}): ToolCall => ({ cell: "courier", server: "post", tool: "send", args: { to: "Anna", text: "x" }, named: false, ...over });

function connections(t: TestContext, file: Record<string, unknown>, env: Record<string, string> = {}): Connections {
  const c = new Connections(parseConnections({ servers: file }, FILE), { env: { PATH: process.env.PATH, ...env }, times: { endMs: 200 } });
  t.after(() => c.close());
  return c;
}

async function failure(p: Promise<unknown>): Promise<ToolFailure> {
  const e = await p.then(() => assert.fail("it answered"), (x: unknown) => x);
  assert.ok(e instanceof ToolFailure, String(e));
  return e;
}

test("only what stands in the file may be called, and only by whom it names", async (t) => {
  const c = connections(t, { post: fake() });
  assert.deepEqual(await c.call(call()), { text: "sent to Anna", data: { id: 7, args: { to: "Anna", text: "x" } } });
  assert.equal((await c.call(call({ cell: "digest", tool: "find", args: {}, named: true }))).isError, undefined, "any = every worker whose manifest names it");

  const no = async (over: Partial<ToolCall>, why: RegExp): Promise<void> => {
    const e = await failure(c.call(call(over)));
    assert.equal(e.kind, "forbidden");
    assert.match(e.message, why);
    assert.equal(c.whyNot(call(over)), e.message, "and it can be asked beforehand");
  };
  await no({ server: "bank" }, /"bank" is not connected.*stem-cell connect/);
  await no({ tool: "delete_all" }, /delete_all.*stem-cell connect allow post delete_all --worker courier/);
  await no({ cell: "digest" }, /digest may not.*--worker digest/);
  await no({ cell: "digest", tool: "find", named: false }, /digest may not/);
  for (const cell of ["any", "an"]) await no({ cell, tool: "find", named: false }, /may not/);
  const both = connections(t, { post: { ...fake(), tools: { send: ["any", "courier"] } } });
  assert.deepEqual([["courier", false], ["digest", true], ["digest", false]].map(([cell, named]) => both.whyNot(call({ cell, named } as Partial<ToolCall>)) === undefined), [true, true, false]);
  assert.equal(c.whyNot(call()), undefined);
});

test("a server is started once for many calls, and again when it has ended", async (t) => {
  const c = connections(t, { post: { ...fake(), tools: { send: "any", die: "any" } } });
  const pid = async (): Promise<unknown> => (await c.call(call({ named: true })), c.running());
  const first = await pid();
  assert.equal(await pid(), first);
  assert.equal((await failure(c.call(call({ tool: "die", named: true })))).kind, "unknown", "it died of this call, so nobody asks it again by himself");
  assert.equal((await c.call(call({ named: true }))).text, "sent to Anna", "the next call finds a new one");
});

test("one worker's trouble with a server does not cut off another one's call", async (t) => {
  const c = connections(t, { post: { ...fake(), tools: { slow: "any", nothing: "any", silence: "any" }, timeout_ms: 1500 } });
  const slow = c.call(call({ tool: "slow", args: { ms: 700 }, named: true }));
  const silent = failure(c.call(call({ tool: "silence", named: true })));
  await new Promise((done) => setTimeout(done, 150));
  assert.equal((await failure(c.call(call({ tool: "nothing", named: true })))).kind, "refused");
  assert.equal(c.running(), 1, "it answers, so it is kept");
  assert.equal((await slow).text, "slow, but here");
  const late = c.call(call({ tool: "slow", args: { ms: 1000 }, named: true }));
  assert.equal((await silent).kind, "unknown");
  assert.equal((await late).text, "slow, but here", "the server is left by the next ones, and ends after its last answer");
});

test("a server that nobody asks is let go, and never while somebody waits for its answer", async (t) => {
  const c = new Connections(parseConnections({ servers: { post: { ...fake(), tools: { send: "any", slow: "any" } } } }, FILE), { env: { PATH: process.env.PATH }, times: { endMs: 200 }, idleMs: 100 });
  t.after(() => c.close());
  const slow = c.call(call({ tool: "slow", args: { ms: 500 }, named: true }));
  await c.call(call({ named: true }));
  assert.equal((await slow).text, "slow, but here");
  assert.equal(c.running(), 1);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(c.running(), 0);
});

test("a key is named in the file and lives in .env, and nobody gets to see it", async (t) => {
  const env = { POST_TOKEN: "very-secret-value", OTHER_TOKEN: "not-for-this-one" };
  const c = connections(t, { post: { ...fake(), env: { FAKE: "{}", TOKEN: "${POST_TOKEN}" }, tools: { send: "any" } } }, env);
  const said = await c.call(call({ named: true, args: { to: "very-secret-value", text: "x" } }));
  assert.deepEqual(said, { text: "sent to [POST_TOKEN]", data: { id: 7, args: { to: "[POST_TOKEN]", text: "x" } } });

  const unset = connections(t, { post: { ...fake(), env: { TOKEN: "${POST_TOKEN}" } } });
  const e = await failure(unset.call(call()));
  assert.deepEqual([e.kind, /POST_TOKEN is not set.*stem-cell secret POST_TOKEN/.test(e.message)], ["forbidden", true]);

  const talks = connections(t, { post: { command: "sh", args: ["-c", 'echo "bad key $TOKEN; $OTHER_TOKEN" >&2; exit 1'], env: { TOKEN: "${POST_TOKEN}" }, tools: { send: ["courier"] } } }, env);
  assert.match((await failure(talks.call(call()))).message, /bad key \[POST_TOKEN\]; *$/, "a server gets its own key and no other");
});

test("a mistake in the file is said with the place and the way out", () => {
  const no = (entry: unknown, why: RegExp): void => assert.throws(() => parseConnections({ servers: { post: entry } }, FILE), why);
  no({ tools: {} }, /connections\.json: post: .*command.*url/);
  no({ command: "x", url: "https://a.example" }, /post: .*one of/);
  no({ command: "x", arguments: [] }, /"arguments" is not known/);
  no({ type: "sse", url: "https://a.example/sse" }, /sse.*older/);
  no({ url: "ftp://a.example" }, /url/);
  no({ url: "http://a.example/mcp", headers: { Authorization: "Bearer ${A_KEY}" } }, /https/);
  no({ url: "https://a.example/mcp", headers: { Authorization: "Bearer abcdefghijklmnop" } }, /headers\.Authorization.*\$\{POST_KEY\}.*\.env/);
  no({ command: "x", env: { GITHUB_TOKEN: "ghp_123" } }, /env\.GITHUB_TOKEN.*\$\{GITHUB_TOKEN\}/);
  no({ command: "x", args: ["--key", "${A_KEY}"] }, /args.*everybody/);
  no({ command: "x", reads: ["notes"] }, /reads.*~\//);
  no({ command: "x", jail: true }, /jail can only be false/);
  no({ command: "x", tools: ["send"] }, /tools.*"any"/);
  no({ command: "x", tools: { send: "all" } }, /tools\.send.*"any"/);
  assert.throws(() => parseConnections({ servers: { "a b": { command: "x" } } }, FILE), /a b/);
  assert.throws(() => parseConnections([], FILE), /connections\.json/);
});

test("what an owner pastes from a service's own page is understood", () => {
  const pasted = { mcpServers: { github: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" } }, files: { type: "stdio", command: "npx", args: ["-y", "some-server@1.2.3"], disabled: false, autoApprove: [] } } };
  assert.deepEqual(parseConnections(pasted, FILE), {
    servers: {
      github: { url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }, tools: {} },
      files: { command: "npx", args: ["-y", "some-server@1.2.3"], tools: {} },
    },
  } satisfies ConnectionsFile, "and no tool of it is allowed yet");
});
