// The glass door: people the owner names look at the pages they were given, and can change nothing (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryJournal, fixedClock } from "@stem-cell/medium";
import { VIEWERS_FILE, addViewer, readViewers, removeViewer, serveGlass } from "../src/glass.js";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const DAY = 86_400_000;

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

async function house(t: { after(fn: () => unknown): void }, over: { password?: string; near?: (ip: string | undefined) => boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "glass-"));
  const clock = fixedClock(NOW);
  const journal = new MemoryJournal(clock);
  const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
  const working = createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    if (over.password && req.headers.authorization !== `Bearer ${over.password}`) return void res.writeHead(401, { "www-authenticate": "Basic" }).end("password?");
    if (req.url === "/_cells") {
      const cell = (name: string): unknown => ({ name, base: `/cell/${name}`, socket: `/run/${name}.sock`, backlog: 1 });
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ cells: [cell("dashboard"), cell("office"), cell("human-inbox")], nav: [{ name: "office", url: "/cell/office/" }, { name: "human-inbox", url: "/cell/human-inbox/" }], missing: ["tg-desk"] }));
    }
    if (req.url === "/cell/office/broken") return void res.writeHead(500).end("office run 12 failed: /home/owner/secret/place");
    if (req.url === "/cell/office/linked") return void res.writeHead(200, { "content-type": "text/html" }).end('<head></head><a class="nav" href="/cell/human-inbox/">Входящие</a>');
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "owner=1" }).end(`page ${req.url}`);
  });
  await new Promise<void>((up) => working.listen(0, "127.0.0.1", up));
  const glass = await serveGlass({ instanceRoot: root, clock, journal, port: 0, log: () => {}, door: { port: (working.address() as AddressInfo).port, ...(over.password ? { password: over.password } : {}) }, ...(over.near ? { near: over.near } : {}) });
  t.after(async () => {
    await glass.close();
    working.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ask = (path: string, o: { method?: string; cookie?: string; headers?: Record<string, string> } = {}): Promise<Answer> =>
    new Promise((done, fail) => {
      const req = request({ host: "127.0.0.1", port: glass.port, path, method: o.method ?? "GET", headers: { ...o.headers, ...(o.cookie ? { cookie: o.cookie } : {}) } }, (res) => {
        let text = "";
        res.on("data", (d: Buffer) => (text += d.toString()));
        res.on("end", () => done({ status: res.statusCode!, headers: res.headers, text }));
      });
      req.on("error", fail);
      req.end();
    });
  /** opens the link as a browser would, and keeps the cookie */
  const enter = async (key: string): Promise<string> => {
    const r = await ask(`/view/${key}`);
    assert.equal(r.status, 302, r.text);
    return r.headers["set-cookie"]![0]!.split(";")[0]!;
  };
  return { root, clock, journal, seen, ask, enter };
}

test("a link opens the pages it was made for, and only as the owner sees them", async (t) => {
  const h = await house(t, { password: "door-secret" });
  const key = addViewer(h.root, "marina", ["dashboard", "office"], NOW + 30 * DAY, NOW);
  const link = await h.ask(`/view/${key}`);
  assert.deepEqual([link.status, link.headers.location], [302, "/"], "the key leaves the address line at once");
  assert.match(link.headers["set-cookie"]![0]!, /HttpOnly; SameSite=Lax/);
  assert.equal(link.headers["referrer-policy"], "no-referrer");
  const cookie = await h.enter(key);

  assert.equal((await h.ask("/", { cookie })).headers.location, "/cell/dashboard/");
  const page = await h.ask("/cell/dashboard/?day=1", { cookie, headers: { authorization: "Bearer guess", "x-anything": "1" } });
  assert.deepEqual([page.status, page.text], [200, "page /cell/dashboard/?day=1"]);
  assert.equal(page.headers["set-cookie"], undefined, "nothing of the working door's comes along but the page");
  const [asked] = h.seen.slice(-1);
  assert.deepEqual([asked!.method, asked!.headers.authorization, asked!.headers.cookie, asked!.headers["x-anything"]], ["GET", "Bearer door-secret", undefined, undefined]);
});

test("another page, an engine's page, and a way round are all the same: not yours", async (t) => {
  const h = await house(t);
  const cookie = await h.enter(addViewer(h.root, "marina", ["office"], NOW + DAY, NOW));
  const before = h.seen.length;
  for (const path of ["/cell/human-inbox/", "/cell/office/../human-inbox/", "/cell/office/%2e%2e/human-inbox/", "/cell/office%2F..%2Fhuman-inbox/", "/_metrics", "/_health", "/cell/office/_health"]) {
    const r = await h.ask(path, { cookie });
    assert.equal(r.status, 404, path);
    assert.match(r.text, /office/, "and says what is");
  }
  assert.equal((await h.ask("/cell/office/events", { cookie })).status, 204, "a page that listens for news is told to stop asking");
  assert.equal(h.seen.length, before, "the working door heard nothing of it");
  const cells = JSON.parse((await h.ask("/_cells", { cookie })).text) as { cells: { name: string; socket?: string }[]; nav: { name: string }[]; missing: unknown[] };
  assert.deepEqual([cells.cells.map((c) => c.name), cells.nav.map((n) => n.name), cells.missing, cells.cells[0]!.socket], [["office"], ["office"], [], undefined]);
});

test("a failure is told without the owner's details, and links that lead nowhere are not links", async (t) => {
  const h = await house(t);
  const cookie = await h.enter(addViewer(h.root, "marina", ["office", "dashboard"], NOW + DAY, NOW));
  const broken = await h.ask("/cell/office/broken", { cookie });
  assert.equal(broken.status, 502);
  assert.doesNotMatch(broken.text, /secret/);
  assert.match((await h.ask("/cell/office/linked", { cookie })).text, /a\.nav\[href\^="\/cell\/"\]:not\(\[href\^="\/cell\/office\/"\]\):not\(\[href\^="\/cell\/dashboard\/"\]\)\{display:none\}.*Входящие/s);
});

test("nothing can be sent through it, whatever the page has buttons for", async (t) => {
  const h = await house(t);
  const cookie = await h.enter(addViewer(h.root, "marina", ["office"], NOW + DAY, NOW));
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) assert.equal((await h.ask("/cell/office/decide", { method, cookie })).status, 405, method);
  assert.ok(h.seen.every((s) => s.method === "GET"));
});

test("without a link, with an old one, and after it was taken back, there is nothing to see", async (t) => {
  const h = await house(t);
  const key = addViewer(h.root, "marina", ["office"], NOW + DAY, NOW);
  assert.equal((await h.ask("/cell/office/")).status, 401);
  assert.equal((await h.ask("/view/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).status, 401);
  const cookie = await h.enter(key);
  assert.equal(removeViewer(h.root, "marina"), true);
  assert.equal((await h.ask("/cell/office/", { cookie })).status, 401, "at once, and with no restart");
  assert.equal(removeViewer(h.root, "marina"), false);

  const again = await h.enter(addViewer(h.root, "marina", ["office"], NOW + DAY, NOW));
  h.clock.advance(DAY + 1);
  const late = await h.ask("/cell/office/", { cookie: again });
  assert.equal(late.status, 401);
  assert.match(late.text, /ask .* for a new one/);
});

test("the key stands nowhere on the disk, and a new link ends the old one", async (t) => {
  const h = await house(t);
  const first = addViewer(h.root, "marina", ["office"], NOW + DAY, NOW);
  assert.doesNotMatch(readFileSync(join(h.root, VIEWERS_FILE), "utf8"), new RegExp(first));
  const second = addViewer(h.root, "marina", ["dashboard"], NOW + DAY, NOW);
  assert.equal((await h.ask(`/view/${first}`)).status, 401);
  assert.equal((await h.ask(`/view/${second}`)).status, 302);
  assert.deepEqual(Object.keys(readViewers(h.root)), ["marina"]);
});

test("it answers its own network only", async (t) => {
  const h = await house(t, { near: () => false });
  const key = addViewer(h.root, "marina", ["office"], NOW + DAY, NOW);
  const r = await h.ask(`/view/${key}`);
  assert.equal(r.status, 403);
  assert.match(r.text, /https/);
});

test("the owner can see who looked, once an hour and not once a click", async (t) => {
  const h = await house(t);
  const cookie = await h.enter(addViewer(h.root, "marina", ["office"], NOW + DAY, NOW));
  for (let i = 0; i < 3; i++) await h.ask("/cell/office/", { cookie });
  h.clock.advance(3_600_000);
  await h.ask("/cell/office/", { cookie });
  const lines = h.journal.read({ cell: "office", step: "view" });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!.note!, /marina/);
});

test("somebody who asks without end is slowed down before the working door notices", async (t) => {
  const h = await house(t);
  const cookie = await h.enter(addViewer(h.root, "marina", ["office"], NOW + DAY, NOW));
  const codes: number[] = [];
  for (let i = 0; i < 130; i++) codes.push((await h.ask("/cell/office/", { cookie })).status);
  assert.equal(codes.filter((c) => c === 200).length, 120);
  assert.equal(codes.at(-1), 429);
  h.clock.advance(60_001);
  assert.equal((await h.ask("/cell/office/", { cookie })).status, 200);
});
