// The relay's patience. Its rules (signature, events, keys) are tested in cell/test/github-relay.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ANSWER_WITHIN_MS, relay, signature } from "../github-relay.js";

const body = Buffer.from('{"ref":"refs/heads/main"}');
const request = { method: "POST", url: "/github", body, headers: { "x-hub-signature-256": signature("s", body), "x-github-event": "push", "x-github-delivery": "d-1" } };
const listen = (server: Server, port: number): Promise<number> => new Promise((ok) => server.listen(port, "127.0.0.1", () => ok((server.address() as AddressInfo).port)));
const close = (server: Server): Promise<void> => new Promise((ok) => server.close(() => ok()));

test("a console that comes back within the window gets the push", async () => {
  const keys: unknown[] = [];
  const consoleServer = createServer((req, res) => {
    keys.push(req.headers["idempotency-key"]);
    res.writeHead(202).end('{"status":"ok"}');
  });
  const port = await listen(consoleServer, 0);
  await close(consoleServer);

  const answer = relay({ secret: "s", target: `http://127.0.0.1:${port}/`, events: ["push"], retryForMs: 5000 }, request);
  await new Promise((r) => setTimeout(r, 200)); // the first knock finds nobody
  await listen(consoleServer, port);
  try {
    assert.equal((await answer).status, 202);
    assert.deepEqual(keys, ["github:d-1"], "one run, under the delivery's own key");
  } finally {
    await close(consoleServer);
  }
});

test("a console that stays down is a 502 that says what a person has to do, inside GitHub's ten seconds", async () => {
  const gone = createServer();
  const port = await listen(gone, 0);
  await close(gone);
  const started = Date.now();
  const r = await relay({ secret: "s", target: `http://127.0.0.1:${port}/`, events: ["push"], retryForMs: 700 }, request);
  assert.equal(r.status, 502);
  assert.match(String(r.body.error), /Redeliver/);
  assert.ok(Date.now() - started >= 500, "it knocked more than once");
  assert.ok(ANSWER_WITHIN_MS < 10_000);
});
