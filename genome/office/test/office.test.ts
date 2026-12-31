// The office is a projection: the page shell is pure (renderOffice), scenes are client-side
// off /events — so the server-side surface to test is the shell and its honesty markers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@stem-cell/cell";
import { renderOffice } from "../steps/office.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test("office shell: canvas, SSE wiring, roster fetch, back link", () => {
  const html = renderOffice();
  // every path in the page is relative: the door mounts this cell at /cell/office/
  for (const s of ['<canvas id="c"', 'EventSource("events")', 'fetch("roster.json")', 'href="/cell/dashboard/"'])
    assert.ok(html.includes(s), `shell should contain ${s}`);
});

test("office shell: scenes are event-driven only (the honesty rule is wired, not prose)", () => {
  const html = renderOffice();
  // needs_human walks a paper; failed raises the bubble; nurse rounds keyed to her events
  for (const s of ['e.status === "needs_human"', 'e.status === "failed"', 'e.cell === "nurse"', "onEvent(JSON.parse(m.data))"])
    assert.ok(html.includes(s), `shell should contain ${s}`);
  // no setInterval-driven fake work: the only interval is the cosmetic coffee break + rAF
  assert.ok(!html.includes("fakeWork"));
});

test("office shell: cell names go through textContent, never innerHTML", () => {
  const html = renderOffice();
  assert.ok(html.includes(".textContent ="));
  assert.ok(!html.includes(".innerHTML"));
});

test("chill zone: idleness is measured (roster lastEventAgoMs + IDLE_MS), events pull workers back", () => {
  const html = renderOffice();
  for (const s of ["lastEventAgoMs", "IDLE_MS", "goChill", "leaveChill", "chill zone"])
    assert.ok(html.includes(s), `shell should contain ${s}`);
  // an event for a chilling worker sends them to the desk BEFORE the work animation
  assert.ok(html.includes("if (w.chilling || w.seat){ leaveChill(w);"));
});

test("real state is reconciled, not invented: applyState wires spool/budget/status to the scene", () => {
  const html = renderOffice();
  for (const s of ["applyState", "w.inbox = c.depth", "w.dead = c.dead", "c.budget.spent >= c.budget.limit",
                   'c.lastStatus === "failed"', 'fetch("roster.json")', "setInterval"])
    assert.ok(html.includes(s), `shell should contain ${s}`);
  // exhausted cells hibernate at the desk — they are excluded from the chill stroll
  assert.ok(html.includes("|| w.exhausted) continue;"));
});

test("navigation: click a desk/worker → that cell's window; bar links to the inbox", () => {
  const html = renderOffice();
  // v2 opened that cell's own window in the inbox. One cell, one workflow, one page in v3 — so the desk
  // opens the console instead, and the link is checked here rather than discovered dead in a week.
  for (const s of ['cv.addEventListener("click"', '?cell=" + encodeURIComponent(w.cell)', 'human-inbox'])
    assert.ok(html.includes(s), `shell should contain ${s}`);
  // v2 opened INBOX_URL + "/cell/<name>" — a page v3 does not have. What must not survive anywhere is a
  // link built that way; every link in the page is now a mount path plus, at most, a query.
  assert.ok(!/\/cell\/[a-z-]+\/cell\//.test(html) && !html.includes('"/cell/" +'), "no link to a page nobody serves");
  assert.ok(!html.includes("127.0.0.1"), "no page carries a host or a port");
});

// ── the port: the roster is a re-shaping of the organism view, not a second measurement ──────────
import { roster } from "../steps/draw.js";

test("roster: real numbers from the organism view, in the field names the page has always used", () => {
  const now = Date.parse("2026-08-01T06:00:00.000Z");
  const r = roster(
    {
      cells: [
        { name: "task-intake", domain: "planning", workflow: "w", consumes: [], produces: [], backlog: 3, dead: 1, runsLastHour: 2, waitingForAPerson: 1, lastEventTs: new Date(now - 5000).toISOString(), lastStatus: "failed" },
        { name: "never-ran", domain: "d", workflow: "w", consumes: [], produces: [], backlog: 0, dead: 0, runsLastHour: 0, waitingForAPerson: 0 },
      ],
      // `scheduled` is part of the organism view since the pulse became a declaration; a fixture that
      // predates a field is how a test keeps passing against a shape that no longer exists
      chains: [], scheduled: [],
      totals: { cells: 2, backlog: 3, dead: 1, waitingForAPerson: 1, spentUsd: 4.5, assumedUsd: 0.25, limitUsd: 5, disabled: 0 },
    },
    now,
  );
  assert.equal(r.openNeedsHuman, 1);
  assert.deepEqual(r.cells[0], {
    cell: "task-intake",
    domain: "planning",
    depth: 3,
    dead: 1,
    lastStatus: "failed",
    lastEventAgoMs: 5000,
    // one pool for the organism, so the zZ marker is organism-wide: when the pool is spent, everybody
    // sleeps. v2 read a per-cell ledger, and two cells could each promise the same euro.
    // Money taken for a call of unknown price is as gone as the rest.
    budget: { spent: 4.75, limit: 5 },
  });
  // a cell that never ran has no age — the page must not animate "0ms ago" for it
  assert.equal(r.cells[1]!.lastEventAgoMs, undefined);
});

test("roster: an empty organism is an empty office, not a crash", () => {
  const r = roster(undefined, Date.now());
  assert.deepEqual(r.cells, []);
  assert.equal(r.openNeedsHuman, 0);
});

test("a poll is a read: the roster is an artifact, and the watch interval is what keeps it fresh", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  const roster = m.serve!.routes.find((r) => r.path === "/roster.json")!;
  // It was a `render` route with a cache on top, which treated the symptom: every poll still entered the
  // queue, and 720 an hour each left a run-record file behind for a page nobody was necessarily reading.
  assert.equal(roster.kind, "artifact");
  assert.equal(roster.max_age_ms, undefined, "an artifact never runs, so there is nothing to cache");
  assert.ok(m.serve!.watch_seconds && m.serve!.watch_seconds > 0, "something has to keep it fresh instead");
  assert.ok(m.serve!.sse, "and the page learns of changes from the journal stream, not from polling harder");
});

test("the page reads only the fields the roster writes (a renamed field is an empty office)", () => {
  // Found 2026-12-17: the roster wrote `cell`, the page read `c.name`, and the room rendered with no workers.
  const r = roster(
    { cells: [{ name: "a", domain: "d", workflow: "w", consumes: [], produces: [], backlog: 0, dead: 0, runsLastHour: 0, waitingForAPerson: 0, lastEventTs: new Date().toISOString(), lastStatus: "ok" }], totals: { spentUsd: 0, limitUsd: 5, waitingForAPerson: 0 } } as never,
    Date.now(),
  );
  const written = new Set(Object.keys(r.cells[0]!));
  const html = renderOffice({});
  // only the two places that walk roster cells: applyState and the boot block
  const apply = html.slice(html.indexOf("function applyState"), html.indexOf("\nfunction ", html.indexOf("function applyState") + 10));
  const boot = html.slice(html.indexOf('fetch("roster.json")'), html.indexOf("applyState(st);", html.indexOf('fetch("roster.json")')));
  assert.ok(apply.length > 50 && boot.length > 50, "the two roster readers were found");
  const read = new Set([...(apply + boot).matchAll(/\bc\.([a-zA-Z]+)\b/g)].map((m) => m[1]!));
  for (const f of read) assert.ok(written.has(f), `the page reads c.${f}, which the roster does not write`);
});
