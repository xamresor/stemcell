// scripts/github-relay.ts — the one door GitHub has into a worker. It lives with the operator's tools, and its
// test lives here because `npm test` runs the workspaces and scripts/ is not one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { relay, signature, verify } from "../../scripts/github-relay.js";

const SECRET = "s3cret";
const push = Buffer.from(JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "o/r" }, commits: [{ id: "a1", message: "fix" }] }));
const headers = (body: Buffer, extra: Record<string, string> = {}): IncomingHttpHeaders => ({
  "x-hub-signature-256": signature(SECRET, body),
  "x-github-event": "push",
  "x-github-delivery": "d-1",
  ...extra,
});

/** A stand-in for the console: records what reached it and answers like serve.ts does. */
async function fakeConsole(answer: (key: string) => { status: number; body: unknown }) {
  const seen: { headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
      const a = answer(String(req.headers["idempotency-key"]));
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cell/github-push/push`;
  return { seen, target, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

test("the signature is GitHub's: sha256= and the HMAC of the raw body", () => {
  assert.equal(signature("It's a Secret to Everybody", "Hello, World!"), "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
  assert.ok(verify(SECRET, push, signature(SECRET, push)));
  assert.ok(!verify(SECRET, push, signature("other", push)));
  assert.ok(!verify(SECRET, push, undefined));
});

test("a signed push reaches the worker once, with the token and the delivery as idempotency key", async () => {
  const keys = new Set<string>();
  const c = await fakeConsole((key) => {
    if (keys.has(key)) return { status: 429, body: { status: "refused", error: "already seen (idempotency key)" } };
    keys.add(key);
    return { status: 202, body: { status: "ok" } };
  });
  try {
    const o = { secret: SECRET, target: c.target, token: "t0k", events: ["push"] };
    const first = await relay(o, { method: "POST", url: "/github", headers: headers(push), body: push });
    assert.equal(first.status, 202);
    assert.equal(c.seen[0]!.headers["idempotency-key"], "github:d-1");
    assert.equal(c.seen[0]!.headers.authorization, "Bearer t0k");
    assert.match(String(c.seen[0]!.headers.prefer), /^respond-async, wait=7$/, "GitHub gives up after ten seconds, and a model takes longer than that");
    assert.deepEqual(c.seen[0]!.body.github, { event: "push", delivery: "d-1" });
    assert.equal(c.seen[0]!.body.ref, "refs/heads/main");

    // GitHub's "Redeliver": the worker refuses the key, and GitHub is told 200 so it stops retrying.
    const again = await relay(o, { method: "POST", url: "/github", headers: headers(push), body: push });
    assert.deepEqual(again, { status: 200, body: { status: "duplicate", delivery: "d-1" } });
  } finally {
    await c.close();
  }
});

test("nothing unsigned, unwanted or malformed is forwarded", async () => {
  const c = await fakeConsole(() => ({ status: 202, body: { status: "ok" } }));
  try {
    const o = { secret: SECRET, target: c.target, events: ["push"] };
    const call = (h: IncomingHttpHeaders, body = push, url = "/github", method = "POST") => relay(o, { method, url, headers: h, body });
    assert.equal((await call(headers(push, { "x-hub-signature-256": signature("wrong", push) }))).status, 401);
    assert.equal((await call({ ...headers(push), "x-hub-signature-256": undefined })).status, 401);
    assert.deepEqual(await call(headers(push, { "x-github-event": "ping" })), { status: 200, body: { status: "pong" } });
    assert.deepEqual(await call(headers(push, { "x-github-event": "issues" })), { status: 202, body: { status: "ignored", event: "issues" } });
    assert.equal((await call(headers(push, { "x-github-delivery": "../../x" }))).status, 400);
    const form = Buffer.from("payload=%7B%7D");
    assert.equal((await call(headers(form), form)).status, 400);
    assert.equal((await call(headers(push), push, "/other")).status, 404);
    assert.equal((await call(headers(push), push, "/github", "GET")).status, 405);
    assert.equal(c.seen.length, 0);
  } finally {
    await c.close();
  }
});

test("a console that is down is a 502, not a crash", async () => {
  const c = await fakeConsole(() => ({ status: 202, body: {} }));
  const target = c.target;
  await c.close();
  const r = await relay({ secret: SECRET, target, events: ["push"] }, { method: "POST", url: "/github", headers: headers(push), body: push });
  assert.equal(r.status, 502);
});
