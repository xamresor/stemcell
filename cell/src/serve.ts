// The HTTP window, and the last piece of machinery six cells were each carrying their own copy of.
//
// In v2 `serve` was a code spec: the cell handed over `handler(req, res)` and got a server. That
// looked like a small favour and was not one — six cells ended up with URL parsing, a content-type
// table, a path-traversal guard written three different ways (one of them wrong), an SSE fan-out
// copied twice, and a `--serve/--watch` dispatch copied six times. About 300 lines that say nothing
// about what any of those cells do.
//
// So here the cell declares routes and layer 2 owns the socket. Four kinds — artifact, static,
// render, invoke — covered every one of those handlers, and the interesting one is `invoke`: an HTTP
// POST does NOT get a private path into the cell. It builds an envelope and goes through the queue
// like a sibling would (LAYERS R1), so the record, the budget, the throttle and the idempotency check
// are the same ones. A page cannot ask a cell for something the wire could not.
//
// ONE DOOR. Cells do not own ports. The organism opens a single socket and mounts every cell that
// declares a window at `/cell/<name>/`, which removes a whole family of problems rather than managing it:
//
//   · a port was a fact about a MACHINE living in a signed, pinned manifest — a target whose 8899 was
//     taken had no legal way to say so. Now the number lives in the environment, once, where machine
//     facts belong (STEM_CELL_CONSOLE_PORT).
//   · the nav was projected from those declared numbers, so moving a port produced a tab pointing at a
//     dead one. v2 ran that way for a week. The nav is now a projection of what was actually MOUNTED, so
//     a tab cannot open a page nobody serves.
//   · cross-page links carried host and port in seven config files. They are relative paths now, and
//     nothing rots.
//   · two instances on one machine used to mean sixteen numbers to keep apart. Now it is one variable.
//
// When cells become separate processes, this same door proxies to unix sockets instead — and nothing in
// any manifest changes, because no manifest ever mentioned a port.
//
// The parts: http.ts is what every door shares, mount.ts is one cell's window, and this file is the doors.
//
// Two things are refused rather than configured:
//   · it binds 127.0.0.1, always. Reachable from another machine is a reverse proxy the deployment
//     owns, and a flag here would be the one thing everybody copies from a tutorial. People who only
//     want to look have a door of their own, glass.ts.
//   · a request body is DATA (invariant 10). It is parsed as JSON, capped, and handed on as a payload;
//     nothing in it is ever read as an instruction.
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { request, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import type { BudgetPort, ClockPort, DeliveryPort, JournalPort } from "@stem-cell/medium";
import { MAX_BODY_BYTES, cellPath, followJournal, listen, openServer, readAllowed, refuseRead, safeJoin, send, sendJson, sendText, shutDown } from "./http.js";
import { RESERVED_SERVE_PATHS } from "./manifest.js";
import { METRICS_CONTENT_TYPE, renderMetrics } from "./metrics.js";
import { matchRoute, mountCell, resolveDeclared, type Mount, type ServeOptions } from "./mount.js";
import type { Cell, Receipt } from "./runtime.js";

export interface Serving {
  /** the door's port — the OS-assigned one when 0 was asked for */
  port: number;
  server: Server;
  mounts: Mount[];
  /** run one mounted cell's workflow; a test and the boot snapshot share it */
  refresh(cellName?: string): Promise<Receipt>;
  close(): Promise<void>;
}

/** The instance's one port. A machine's fact, in the place machine facts live. */
export const CONSOLE_PORT_ENV = "STEM_CELL_CONSOLE_PORT";
export const DEFAULT_CONSOLE_PORT = 8899;

export function consolePort(o: { port?: number } = {}): number {
  if (o.port !== undefined) return o.port;
  const fromEnv = Number(process.env[CONSOLE_PORT_ENV]);
  return Number.isInteger(fromEnv) && fromEnv >= 0 && fromEnv <= 65535 ? fromEnv : DEFAULT_CONSOLE_PORT;
}

type Tab = NonNullable<Mount["ui"]>;
type Windowed = { name: string; ui?: Tab };

/**
 * The nav, ordered. Group first, then order: `order` is only meaningful inside a group — two cartridges
 * written by different people both call themselves order = 1, and sorting on it alone sent `/` to the картотека
 * instead of the console overview. "core" comes first because that is what it means.
 *
 * It is built from what is actually there, so a tab cannot open a page nobody serves.
 */
function navOf(windows: Windowed[]): { name: string; tab: string; icon?: string; group?: string; url: string }[] {
  const rank = (group?: string): number => (group === "core" ? 0 : group === undefined ? 1 : 2);
  return windows
    .flatMap((w) => (w.ui ? [{ name: w.name, ui: w.ui }] : []))
    .sort((a, b) => rank(a.ui.group) - rank(b.ui.group) || (a.ui.order ?? 99) - (b.ui.order ?? 99) || a.name.localeCompare(b.name))
    .map(({ name, ui }) => ({
      name,
      tab: ui.tab,
      ...(ui.icon ? { icon: ui.icon } : {}),
      ...(ui.group ? { group: ui.group } : {}),
      url: `/cell/${name}/`,
    }));
}

/** `/` goes to the first tab, so a person types one address and never a path. */
function openFirstTab(res: ServerResponse, windows: Windowed[], none: string): void {
  const first = navOf(windows)[0];
  if (!first) return sendText(res, 200, none);
  res.writeHead(302, { location: first.url });
  res.end();
}

/**
 * Open the organism's one door and mount every cell handed to it.
 *
 * `/cell/<name>/…` is a cell's window. `/_cells` is the fact everything else used to guess: what is
 * ACTUALLY mounted right now, not what some manifest declared. `/` goes to the first tab in the nav, so
 * a person types one address and never a port.
 *
 * Nothing here exits the process, so a test drives exactly the code the CLI does.
 */
export async function serveConsole(cells: Cell[], o: ServeOptions): Promise<Serving> {
  const log = o.log ?? ((l: string) => console.log(l));
  const mounts = cells.map((c) => mountCell(c, o));
  const byName = new Map(mounts.map((m) => [m.name, m]));

  const metrics = (): string =>
    renderMetrics({
      cells: mounts.map((m) => ({ name: m.name, enabled: m.cell.enabled, ...(m.cell.manifest.max_runs_per_hour !== undefined ? { maxRunsPerHour: m.cell.manifest.max_runs_per_hour } : {}) })),
      journal: o.journal,
      ...(o.delivery ? { delivery: o.delivery } : {}),
      ...(o.budget ? { budget: o.budget } : {}),
      nowMs: o.clock.now(),
      ...(o.version !== undefined ? { version: o.version } : {}),
    });

  // The list of ACTIVE cells, which nothing could answer before: a registry says what was declared, and
  // this says what is running and answering right now.
  const active = (): unknown => ({
    cells: mounts.map((m) => ({
      name: m.name,
      base: m.base,
      enabled: m.cell.enabled,
      routes: m.decl.routes.map((r) => ({ path: r.path, kind: r.kind })),
      ...(m.ui ? { ui: m.ui } : {}),
      ...(o.delivery ? { backlog: o.delivery.depth(m.name), dead: o.delivery.deadCount(m.name) } : {}),
    })),
    nav: navOf(mounts),
  });

  const server = openServer(async (req, res, url) => {
    if (url.pathname !== "/_health" && !readAllowed(req, o.readPassword)) return refuseRead(res);
    // Read-only, like the pages and `/_health`, and behind the same loopback. It exposes nothing a scraper
    // could not read off the console; what it buys is that nobody has to be looking.
    if (url.pathname === "/_metrics") return send(res, 200, METRICS_CONTENT_TYPE, metrics());
    if (url.pathname === "/_cells") return sendJson(res, 200, active());
    if (url.pathname === "/") return openFirstTab(res, mounts, "no cell with a window is mounted here");

    const target = cellPath(url.pathname);
    const mount = target && byName.get(target.name);
    if (!mount) return sendText(res, 404, `nothing is mounted at ${url.pathname}\n\nmounted:\n${mounts.map((x) => `  ${x.base}/`).join("\n") || "  (nothing)"}\n`);
    await mount.handle(req, res, target.rest, url.searchParams);
  });

  for (const mount of mounts) {
    if (o.snapshot ?? mount.decl.snapshot) {
      const receipt = await mount.refresh();
      log(`  · ${mount.name}: boot snapshot ${receipt.status}`);
    }
  }

  const actual = await listen(server, { port: consolePort(o) });
  // One journal poll for the whole door. Twelve windows used to mean twelve polls of the same file.
  const unfollow = followJournal(o.journal, o.ssePollMs ?? 500, () => mounts.flatMap((m) => [...m.clients]));
  log(`  📡 one door → http://127.0.0.1:${actual}`);
  for (const mount of mounts) {
    log(`      ${`${mount.base}/`.padEnd(28)} ${mount.ui ? `${mount.ui.icon ?? ""} ${mount.ui.tab}` : "(no tab)"}`);
  }
  log(`      ${"/_cells".padEnd(28)} what is actually mounted`);
  log(`      ${"/_metrics".padEnd(28)} prometheus text, for when nobody is looking`);

  return {
    port: actual,
    server,
    mounts,
    refresh: (cellName) => {
      const target = cellName ? byName.get(cellName) : mounts[0];
      if (!target) throw new Error(`no cell named ${cellName} is mounted here`);
      return target.refresh();
    },
    close: async () => {
      unfollow();
      for (const mount of mounts) mount.stop();
      await shutDown(server);
    },
  };
}

/** One cell on the door — the same code path, mounting exactly one. Handy for debugging a single window. */
export const serveCell = (cell: Cell, o: ServeOptions): Promise<Serving> => serveConsole([cell], o);

/** Where a cell's window listens when it is its own process. One per CELL, not per copy: only copy 1 serves. */
export const socketPathFor = (instanceRoot: string, cell: string): string => join(instanceRoot, "out", "sockets", `${cell}.sock`);

/**
 * Serve one cell's window on a unix socket, because this cell is its own process now.
 *
 * The paths are unchanged — `/cell/<name>/…`, exactly what the door forwards — so the same handler answers
 * whether it was reached through a port or through a socket, and a page cannot tell. A socket rather than a
 * port is also strictly more private: 0600 on a file, instead of a loopback port every local user can reach.
 *
 * Only COPY 1 of a cell calls this. Copies exist for work; a page is not throughput (decided 2026-08-02),
 * and two copies drawing one page into a shared `cellOut` could tear the file.
 */
export async function serveCellSocket(cell: Cell, o: ServeOptions & { socketPath: string }): Promise<Serving> {
  const log = o.log ?? ((l: string) => console.log(l));
  const mount = mountCell(cell, o);
  mkdirSync(dirname(o.socketPath), { recursive: true });
  // a socket file left behind by a killed process would refuse the bind; the process that owns the name is
  // whoever is running now
  rmSync(o.socketPath, { force: true });

  const server = openServer(async (req, res, url) => {
    const target = cellPath(url.pathname);
    if (target?.name !== mount.name) return sendText(res, 404, `this socket serves ${mount.base}/ and nothing else`);
    await mount.handle(req, res, target.rest, url.searchParams);
  });

  if (o.snapshot ?? mount.decl.snapshot) {
    const receipt = await mount.refresh();
    log(`  · boot snapshot ${receipt.status}`);
  }
  await listen(server, { socketPath: o.socketPath });
  // 0600: a window on a socket is reachable by this user and nobody else, which a loopback port never was
  chmodSync(o.socketPath, 0o600);
  log(`  📡 ${mount.base}/ on ${o.socketPath} (0600)`);
  const unfollow = followJournal(o.journal, o.ssePollMs ?? 500, () => mount.clients);

  return {
    port: 0,
    server,
    mounts: [mount],
    refresh: () => mount.refresh(),
    close: async () => {
      unfollow();
      mount.stop();
      await shutDown(server);
      rmSync(o.socketPath, { force: true });
    },
  };
}

export interface DoorOptions {
  /** every route but /_health asks for this when set — see readAllowed */
  readPassword?: string;
  instanceRoot: string;
  /** every cell that declares a window, with its tab — the nav is still a projection of manifests */
  cells: Windowed[];
  port?: number;
  log?: (line: string) => void;
  /**
   * The shared stores, for `/_metrics`.
   *
   * The door owns nothing and proxies everything, so it would be in character to proxy this too — and
   * that would be wrong. Concatenating one exposition per cell repeats every `# HELP` and `# TYPE`
   * line, which a strict scraper rejects outright. And it is unnecessary: backlog, dead letters and
   * the budget all live in stores the whole organism shares, so the door can answer for all of them
   * at once by reading, exactly as the in-process console does.
   *
   * Absent = `/_metrics` says so with a 503 rather than quietly serving a page of zeroes. A metric
   * that is silently zero is worse than a metric that is missing: one pages somebody, the other lies.
   */
  metrics?: { journal: JournalPort; clock: ClockPort; delivery?: DeliveryPort; budget?: BudgetPort; version?: string };
  /** every cell the instance knows, whether or not it has a window — a worker still has a backlog */
  allCells?: { name: string; enabled?: boolean; maxRunsPerHour?: number }[];
}

/**
 * The door, when the cells are processes: it proxies and owns nothing.
 *
 * Same addresses as the in-process console — `/cell/<name>/…`, `/_cells`, `/` — so nothing a person or a page
 * knows changes when cells move out of this process. The nav is still built from what is actually REACHABLE:
 * a cell whose socket is missing or refuses a connection is not in it, which is the same rule as before
 * (a tab cannot open a page nobody serves) applied to a different kind of absence.
 */
export async function serveDoor(o: DoorOptions): Promise<{ port: number; server: Server; close: () => Promise<void> }> {
  const log = o.log ?? ((l: string) => console.log(l));

  const reachable = (): (Windowed & { socketPath: string })[] =>
    o.cells.map((c) => ({ ...c, socketPath: socketPathFor(o.instanceRoot, c.name) })).filter((c) => existsSync(c.socketPath));

  const server = openServer((req, res, url) => {
    if (url.pathname !== "/_health" && !readAllowed(req, o.readPassword)) return refuseRead(res);
    if (url.pathname === "/_metrics") {
      if (!o.metrics) return sendText(res, 503, "this door was started without the stores, so it can measure nothing. A page of zeroes would be a lie.\n");
      const { clock, ...stores } = o.metrics;
      // Every cell the instance knows, not just the ones with a window: a worker with no page is
      // exactly the cell whose backlog nobody would otherwise see.
      const cells = o.allCells ?? o.cells.map((c) => ({ name: c.name }));
      return send(res, 200, METRICS_CONTENT_TYPE, renderMetrics({ ...stores, cells, nowMs: clock.now(), instanceRoot: o.instanceRoot }));
    }

    const up = reachable();
    if (url.pathname === "/_cells") {
      // What is RUNNING and answering, which is the only honest answer to "which cells are up" once a
      // cell can be a process that died.
      return sendJson(res, 200, {
        cells: up.map((c) => ({ name: c.name, base: `/cell/${c.name}`, socket: c.socketPath, ...(c.ui ? { ui: c.ui } : {}) })),
        missing: o.cells.filter((c) => !up.some((u) => u.name === c.name)).map((c) => c.name),
        nav: navOf(up),
      });
    }
    if (url.pathname === "/") return openFirstTab(res, up, "no cell with a window is running here — check: systemctl --user status 'stem-cell-cell@*'");

    const target = up.find((c) => c.name === cellPath(url.pathname)?.name);
    if (!target) return sendText(res, 404, `nothing is running at ${url.pathname}\n\nrunning:\n${up.map((c) => `  /cell/${c.name}/`).join("\n") || "  (nothing)"}\n`);

    // Forward the request verbatim: same path, same method, same headers. The cell's own handler answers, so
    // a page cannot tell whether it was reached through this door or directly.
    const upstream = request({ socketPath: target.socketPath, path: req.url ?? "/", method: req.method ?? "GET", headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", (e) => {
      // A socket file that exists but refuses is a copy that died between the listing and the request. Say
      // that, rather than a generic 500 that sends somebody reading the wrong log.
      if (!res.headersSent) sendText(res, 502, `${target.name} has a socket but is not answering: ${e.message}`);
      else res.end();
    });
    // The page was closed: hang up on the cell too. Without this every closed page left its event stream
    // attached inside the cell for ever, which also kept its watch timer drawing for nobody.
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });

  const actual = await listen(server, { port: consolePort(o) });
  const up = reachable();
  log(`  📡 one door → http://127.0.0.1:${actual} · proxying to ${up.length} of ${o.cells.length} window(s)`);
  for (const c of o.cells) log(`      ${`/cell/${c.name}/`.padEnd(28)} ${up.some((u) => u.name === c.name) ? "running" : "not running"}`);

  return { port: actual, server, close: () => shutDown(server) };
}

/** Re-exported so a caller of the doors does not have to know which part each piece lives in. */
export { MAX_BODY_BYTES, RESERVED_SERVE_PATHS, matchRoute, mountCell, readAllowed, resolveDeclared, safeJoin, type Mount, type ServeOptions };
