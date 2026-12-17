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
// Two things are refused rather than configured:
//   · it binds 127.0.0.1, always. Reachable from another machine is a reverse proxy the deployment
//     owns, and a flag here would be the one thing everybody copies from a tutorial.
//   · a request body is DATA (invariant 10). It is parsed as JSON, capped, and handed on as a payload;
//     nothing in it is ever read as an instruction.
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import type { ClockPort, JournalPort, StepEvent } from "@stem-cell/medium";
import type { BudgetPort, DeliveryPort } from "@stem-cell/medium";
import { interpolate } from "./executors.js";
import { METRICS_CONTENT_TYPE, renderMetrics } from "./metrics.js";
import { RESERVED_SERVE_PATHS, type ServeDecl, type ServeRoute } from "./manifest.js";
import { VIEW_STEP } from "./projections.js";
import type { Cell } from "./runtime.js";
import type { Receipt } from "./runtime.js";

/** The bodies a declared route can send. Anything not here is an application/octet-stream download. */
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff2": "font/woff2",
};

/** A request body big enough to be a mistake. 64 KB is a generous form and a stingy upload. */
export const MAX_BODY_BYTES = 64 * 1024;

/** How often a repeated view is worth one journal line. The "screen is on" signal, not an audit log. */
export const VIEW_DEBOUNCE_MS = 8_000;

/**
 * The door's reading lock (2026-12-17).
 *
 * The pages were open to anything that reaches loopback — every other user and service on the box. That
 * was a fair trade while pages showed queue lengths. It is not once a cell reads mail: the pages then show
 * what strangers wrote, names and all. With `STEM_CELL_CONSOLE_PASSWORD` set, every route but `/_health`
 * asks for it: a browser offers its own dialog (HTTP Basic, any user name), a script sends
 * `Authorization: Bearer <password>`. Compared in constant time, because this one IS a login. Unset = open,
 * as before, and the start-up line says so.
 */
export function readAllowed(req: IncomingMessage, password: string | undefined): boolean {
  if (!password) return true;
  const header = req.headers.authorization ?? "";
  let offered = "";
  if (header.startsWith("Bearer ")) offered = header.slice(7).trim();
  else if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    offered = decoded.slice(decoded.indexOf(":") + 1);
  }
  const a = createHash("sha256").update(offered).digest();
  const b = createHash("sha256").update(password).digest();
  return timingSafeEqual(a, b);
}

function refuseRead(res: ServerResponse): void {
  res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Basic realm="stem-cell", charset="UTF-8"' });
  res.end("this console asks for its password (STEM_CELL_CONSOLE_PASSWORD on the machine that runs it)\n");
}

export interface ServeOptions {
  /** every route but /_health asks for this when set — see readAllowed */
  readPassword?: string;
  journal: JournalPort;
  clock: ClockPort;
  delivery?: DeliveryPort;
  /** the pool, for `/_metrics`. Absent = the budget lines are simply not exported. */
  budget?: BudgetPort;
  /** the release, so `stemcell_build_info` can tell a dashboard a rollback from a restart */
  version?: string;
  /** the door's port. One number for the whole instance; 0 lets the OS pick, which is what tests use. */
  port?: number;
  /** re-run the workflow on an interval; absent = whatever the manifest declared */
  watchSeconds?: number;
  /** how often the SSE stream looks for new journal events */
  ssePollMs?: number;
  /** skip the boot snapshot (a test does not want a run just for opening a socket) */
  snapshot?: boolean;
  /**
   * How an `emit` route reaches the wire. Passed in rather than taken from the cell, because putting an
   * envelope on the wire on a person's behalf is the caller's decision to allow: a window opened without
   * this can only be read from.
   *
   * It takes the CELL whose route was hit, not just the type. Resolving by type instead was wrong the
   * moment two cells produce the same one: the envelope would be attributed to whichever was found first,
   * and fanOut excludes the producer from its own consumers — so the real sender could be delivered its
   * own message and the wrong one credited with sending it.
   */
  emit?: (cellName: string, type: string, payload: Record<string, unknown>, idempotencyKey: string) => { consumers: string[]; delivered: string[]; deduped: string[] };
  /**
   * The shared secret the two routes that DO something — `emit` and `invoke` — require.
   *
   * This is NOT access control and calling it that would be flattering it. The door binds 127.0.0.1;
   * what the token buys is that on a client's server, where other users and other services all reach
   * loopback, the acting routes need something the passer-by does not have while the read-only pages
   * stay open. It lives in the environment (`STEM_CELL_CONSOLE_TOKEN`), because a token in a config
   * file is invariant 8 broken.
   *
   * **Absent means CLOSED, not open** (invariant 10 — effects are default-deny). It used to mean open:
   * the check was `if (wantsPost && o.actionToken)`, so an instance that simply never set the variable
   * — the overwhelmingly likely state of a fresh landing — served `emit` and `invoke` to anything on
   * loopback. The safe configuration must be the one you get by doing nothing, and forgetting an
   * environment variable must fail towards refusing rather than towards acting.
   */
  actionToken?: string;
  /**
   * Say out loud that this machine has one owner and the acting routes may run unlocked.
   *
   * The escape hatch has to exist — a workstation with a single user has nobody to keep out, and a
   * console you cannot POST to is not a console. It just has to be a DECISION (`STEM_CELL_CONSOLE_OPEN=1`),
   * not the default you land in by omission.
   */
  allowUnlockedActions?: boolean;
  /** where the log lines go; a test passes a sink */
  log?: (line: string) => void;
}

const contentTypeFor = (path: string, override?: string): string =>
  override ?? CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

/**
 * Resolve a declared path. `{{config.x}}` and `{{paths.x}}` are filled first, because "the directory
 * named in config" is the case v2 needed real code for. A relative result sits under the cell's own
 * out/; an absolute one is taken as written — the deployment naming an absolute directory is a
 * deliberate act by the machine's owner, not something to second-guess.
 */
export function resolveDeclared(cell: Cell, raw: string): string {
  const filled = interpolate(raw, {
    runId: "serve",
    cell: cell.manifest.name,
    workflow: cell.manifest.workflow,
    type: "serve",
    input: {},
    state: {},
    config: cell.config,
    paths: cell.paths,
    spent: 0,
  });
  return isAbsolute(filled) ? filled : resolve(cell.paths.cellOut, filled);
}

/**
 * The traversal guard, in one place instead of three. The declared directory is trusted; everything
 * after the prefix came from the world.
 *
 * It checks the resolved path AND its realpath, because a symlink inside a served directory is the
 * escape the string check misses — which is how one of v2's three copies was wrong.
 */
export function safeJoin(root: string, untrusted: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(untrusted);
  } catch {
    return undefined; // a malformed escape is not a filename
  }
  if (decoded.includes("\0")) return undefined;
  if (decoded.split(/[/\\]/).some((seg) => seg === "..")) return undefined;
  const full = resolve(root, decoded.replace(/^\/+/, ""));
  const inside = (p: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
  if (!inside(full)) return undefined;
  try {
    if (!inside(realpathSync(full))) return undefined;
  } catch {
    /* missing file: the 404 below says so, and there is nothing to escape through */
  }
  return full;
}

/** Match a request path against the declared routes: exact first, then static prefixes, longest wins. */
export function matchRoute(routes: ServeRoute[], pathname: string): { route: ServeRoute; rest: string } | undefined {
  const exact = routes.find((r) => r.kind !== "static" && r.path === pathname);
  if (exact) return { route: exact, rest: "" };
  const prefixes = routes.filter((r) => r.kind === "static" && pathname.startsWith(r.path)).sort((a, b) => b.path.length - a.path.length);
  const hit = prefixes[0];
  return hit ? { route: hit, rest: pathname.slice(hit.path.length) } : undefined;
}

/**
 * Read a body, stopping at the cap.
 *
 * It PAUSES rather than destroying the request, because destroying it takes the answer with it: the
 * caller sees a dropped connection instead of "your body was too big", which is the least helpful
 * possible way to say no. The socket is closed after the 413 has actually gone out.
 */
const readBody = (req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> =>
  new Promise((done, fail) => {
    let size = 0;
    let over = false;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        req.pause();
        done({ tooLarge: true });
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!over) done({ text: Buffer.concat(chunks).toString("utf8") });
    });
    req.on("error", fail);
  });

const send = (res: ServerResponse, code: number, type: string, body: string): void => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

/** What one mounted cell is, from the door's point of view. */
export interface Mount {
  name: string;
  /** where this cell answers: "/cell/<name>" (no trailing slash) */
  base: string;
  cell: Cell;
  decl: ServeDecl;
  /** the tab, if this cell declared one — the nav is built from mounts, never from a list */
  ui?: { tab: string; group?: string; icon?: string; order?: number };
  handle(req: IncomingMessage, res: ServerResponse, pathname: string, search: URLSearchParams): Promise<void>;
  /** one workflow run — the boot snapshot, a watch tick and a test all share it */
  refresh(): Promise<Receipt>;
  /** an SSE client attached to THIS cell's stream */
  attach(res: ServerResponse): void;
  detach(res: ServerResponse): void;
  /** clients currently listening to this cell */
  clients: Set<ServerResponse>;
  stop(): void;
}

/**
 * Mount one cell: everything a window does, minus the socket. The door owns the socket; this owns the
 * routes, the snapshot, the watch timer and the view debounce.
 */
export function mountCell(cell: Cell, o: ServeOptions): Mount {
  const decl: ServeDecl | undefined = cell.manifest.serve;
  if (!decl) throw new Error(`${cell.manifest.name}: no [serve] block in the manifest — there is no window to open`);
  const name = cell.manifest.name;
  const log = o.log ?? ((l: string) => console.log(l));

  // A counter, because a timestamp is not unique. Two renders inside the same millisecond produced the
  // same idempotency key, the wire refused the second as already-seen, and a person reloading a busy page
  // got a 503 that meant nothing. Found by probing max_age_ms against a clock a test owns — where every
  // request lands in the same millisecond by construction.
  let runSeq = 0;

  /**
   * One honest run through the front door, for the boot snapshot, the watch interval and every render
   * route. It enters with the reserved SELF_TYPE, so a cell that only draws a page needs no wire type —
   * and the record, the budget, the throttle and the idempotency check are still the same ones.
   */
  const runWorkflow = async (payload: Record<string, unknown>): Promise<Receipt> =>
    cell.render(payload, `serve:${name}:${o.clock.now()}:${++runSeq}`);

  // When each render route last actually ran, by the CELL's clock. Deliberately not the artifact's mtime:
  // mtime is wall-clock and the clock is injectable, so comparing them mixes two different times — on a
  // machine whose clock a test owns the cache would answer nonsense. In memory, so the first request after
  // a restart always runs, which is the safe direction to be wrong in.
  const lastRun = new Map<string, number>();

  let lastView = 0;
  /** The "a person is looking at this" signal every projection reads. Debounced: it is not an audit log. */
  const noteView = (path: string): void => {
    const now = o.clock.now();
    if (now - lastView < VIEW_DEBOUNCE_MS) return;
    lastView = now;
    o.journal.append({ runId: `view:${now}`, cell: name, step: VIEW_STEP, executor: "code", ms: 0, outputHash: "", status: "ok", note: path });
  };

  const sendFile = (res: ServerResponse, file: string, route: ServeRoute): void => {
    if (!existsSync(file) || !statSync(file).isFile()) {
      // Not a server error and not the client's fault: the genome has not written it yet. Saying so
      // beats an empty 200, which is how a stale page reads as a working one.
      send(res, 503, "text/plain; charset=utf-8", `${name}: nothing at ${route.path} yet — the workflow has not produced ${file}`);
      return;
    }
    res.writeHead(200, { "content-type": contentTypeFor(file, route.content_type), "cache-control": "no-store", "content-length": statSync(file).size });
    createReadStream(file).pipe(res);
  };

  // Clients listening to this cell. The POLL that feeds them belongs to the door, not to a mount: one
  // read of the journal fans out to every page of every cell, so twelve windows cost one read.
  const clients = new Set<ServerResponse>();

  const handle = async (req: IncomingMessage, res: ServerResponse, pathname: string, search: URLSearchParams): Promise<void> => {
    const url = { pathname, searchParams: search };
    const method = req.method ?? "GET";

    // ── the two paths layer 2 answers itself ─────────────────────────────────
    if (decl.sse && url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (url.pathname === "/_health") {
      // Liveness, not the landing gate's health report: what this socket can answer about itself
      // without opening a single file the cell owns.
      send(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          cell: name,
          enabled: cell.enabled,
          base: `/cell/${name}`,
          routes: decl.routes.map((r) => ({ path: r.path, kind: r.kind })),
          // An operator should be able to see the posture of the acting routes without trying one —
          // and all three states are worth distinguishing, because "open" is now a decision somebody
          // made rather than the shape of an instance nobody configured.
          actions: o.actionToken ? "token" : o.allowUnlockedActions ? "open" : "closed",
          /** @deprecated read `actions` — kept so an older console page does not go blank */
          actionsLocked: Boolean(o.actionToken),
          ...(o.delivery ? { backlog: o.delivery.depth(name), dead: o.delivery.deadCount(name) } : {}),
        }),
      );
      return;
    }

    const matched = matchRoute(decl.routes, url.pathname);
    if (!matched) {
      // Default-deny, same as effects: an undeclared path is not served, and the answer says what is.
      send(res, 404, "text/plain; charset=utf-8", `${name}: nothing is declared at ${url.pathname}\n\ndeclared:\n${[...decl.routes.map((r) => `  ${r.path} (${r.kind})`), ...(decl.sse ? ["  /events (sse)"] : []), "  /_health"].join("\n")}\n`);
      return;
    }
    const { route, rest } = matched;
    const wantsPost = route.kind === "invoke" || route.kind === "emit";
    if (wantsPost && method !== "POST") {
      // A GET that changes the world is the oldest mistake in HTTP; a link-preview fetcher would fire it.
      send(res, 405, "text/plain; charset=utf-8", `${route.path} builds an envelope — POST it`);
      return;
    }
    if (wantsPost) {
      if (o.actionToken) {
        // Compared in constant time since 2026-12-17: the door now sits in front of mail, and a lock that
        // can be timed is a weaker lock for no saving.
        const header = req.headers.authorization ?? "";
        const offered = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
        if (!timingSafeEqual(createHash("sha256").update(offered).digest(), createHash("sha256").update(o.actionToken).digest())) {
          send(res, 401, "text/plain; charset=utf-8", `${route.path} does something, and this instance locks the routes that do: send Authorization: Bearer <STEM_CELL_CONSOLE_TOKEN>`);
          return;
        }
      } else if (!o.allowUnlockedActions) {
        // 403, not 401: no credential the caller could produce would help. Only the operator can.
        send(
          res,
          403,
          "text/plain; charset=utf-8",
          `${route.path} does something, and this instance has no console token, so the routes that act are closed.\n\n` +
            `Set STEM_CELL_CONSOLE_TOKEN to a secret and send it as Authorization: Bearer <token>,\n` +
            `or, if this machine has one owner and nobody to keep out, say so: STEM_CELL_CONSOLE_OPEN=1\n`,
        );
        return;
      }
    }
    const body = wantsPost ? await readBody(req) : undefined;
    if (body && "tooLarge" in body) {
      res.writeHead(413, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end(`body over ${MAX_BODY_BYTES} bytes`);
      res.on("finish", () => req.destroy()); // the answer first, then hang up on the rest of the upload
      return;
    }
    let payload: Record<string, unknown> = {};
    if (body && "text" in body) {
      try {
        const parsed = body.text.trim() ? JSON.parse(body.text) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("a payload is a JSON object");
        payload = parsed as Record<string, unknown>;
      } catch (e) {
        send(res, 400, "text/plain; charset=utf-8", `body must be a JSON object: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    // The caller's own key when it sent one — that is what makes a double-click harmless (invariant 5).
    const header = req.headers["idempotency-key"];
    const sentKey = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!wantsPost && method !== "GET" && method !== "HEAD") {
      send(res, 405, "text/plain; charset=utf-8", `${route.path} is a read — GET it`);
      return;
    }

    switch (route.kind) {
      case "artifact": {
        noteView(url.pathname);
        sendFile(res, resolveDeclared(cell, route.file ?? ""), route);
        return;
      }

      case "static": {
        const root = resolveDeclared(cell, route.dir ?? "");
        const file = safeJoin(root, rest);
        if (!file) {
          send(res, 400, "text/plain; charset=utf-8", "that path does not resolve inside the served directory");
          return;
        }
        noteView(url.pathname);
        // No directory listing, ever: a listing is an inventory of a client's machine, and nobody
        // declared it. A directory means index.html or nothing.
        const target = existsSync(file) && statSync(file).isDirectory() ? join(file, "index.html") : file;
        sendFile(res, target, route);
        return;
      }

      case "render": {
        // A reload is a READ; only a stale artifact is work. A page that polls itself used to turn every
        // poll into a run — 720 an hour for the office, each one a run-record file on disk — and a
        // hundred open tabs cost a hundred times that. With max_age_ms they all cost at most one run per
        // interval. Only when the request carries no query: a question with parameters is a new question.
        noteView(url.pathname);
        const target = resolveDeclared(cell, route.file ?? "");
        if (route.max_age_ms !== undefined && ![...url.searchParams.keys()].length && existsSync(target)) {
          const ran = lastRun.get(route.path);
          if (ran !== undefined && o.clock.now() - ran < route.max_age_ms) {
            sendFile(res, target, route);
            return;
          }
        }
        const receipt = await runWorkflow({ source: "serve", path: url.pathname, query: Object.fromEntries(url.searchParams) });
        if (receipt.status === "refused") {
          send(res, 503, "text/plain; charset=utf-8", `${name} declined this run: ${receipt.error ?? "refused"}`);
          return;
        }
        if (receipt.status === "failed") {
          send(res, 500, "text/plain; charset=utf-8", `${name} run ${receipt.runId} failed: ${receipt.error ?? "no reason recorded"}`);
          return;
        }
        lastRun.set(route.path, o.clock.now());
        // needs_human still has artifacts worth showing — the page is how a person sees the reason.
        sendFile(res, target, route);
        return;
      }

      case "emit": {
        // A person sending a message, not a person entering a cell. There is no run to record and no
        // budget to hold: the contact rule delivers it to whoever declares the type, the journal gets a
        // line so every projection sees that it happened, and the output feed keeps the envelope itself.
        // That last part is why this cell needs no private store for what people wrote.
        if (!o.emit) {
          send(res, 500, "text/plain; charset=utf-8", "this window was opened without a way to reach the wire");
          return;
        }
        const key = sentKey || `${route.type}:${o.clock.now()}`;
        try {
          const fan = o.emit(name, route.type!, payload, key);
          o.journal.append({
            runId: `emit:${key}`,
            cell: name,
            step: "emit",
            executor: "code",
            ms: 0,
            outputHash: "",
            status: "ok",
            note: `${route.type} → ${fan.delivered.join(", ") || "(nobody consumes this)"}`,
          });
          send(res, 202, "application/json; charset=utf-8", JSON.stringify({ type: route.type, idempotencyKey: key, ...fan }));
        } catch (e) {
          // A refusal from the wire is the caller's problem to see, not a 500 to be swallowed
          send(res, 400, "text/plain; charset=utf-8", e instanceof Error ? e.message : String(e));
        }
        return;
      }

      case "invoke": {
        // Without a caller's key we mint one, and a retry is then a second run by definition.
        const key = sentKey || `serve:${route.path}:${o.clock.now()}`;
        // The manifest guarantees an invoke route names a consumed type, so there is nothing to guess.
        const routeType = route.type;
        const receipt = await cell.invoke(
          { ...payload, source: "serve", path: url.pathname },
          { idempotencyKey: key, ...(routeType !== undefined ? { type: routeType } : {}) },
        );
        const code = receipt.status === "ok" ? 202 : receipt.status === "refused" ? 429 : receipt.status === "needs_human" ? 202 : 500;
        send(
          res,
          code,
          "application/json; charset=utf-8",
          JSON.stringify({ runId: receipt.runId, status: receipt.status, ...(receipt.error !== undefined ? { error: receipt.error } : {}), emitted: receipt.emitted }),
        );
        return;
      }
    }
  };

  const every = o.watchSeconds ?? decl.watch_seconds;
  const watchTimer = every
    ? setInterval(() => {
        // Nobody is listening, so there is nothing to keep fresh FOR. An organism that recomputes pages
        // no one has open is an organism burning a budget and a disk on an empty room; a page that opens
        // later triggers its own run through the route. A watch interval is for pages that are watching.
        if (!clients.size) return;
        void runWorkflow({ source: "serve", reason: "watch" }).catch((e) => log(`  ✗ watch run failed: ${e instanceof Error ? e.message : String(e)}`));
      }, every * 1000)
    : undefined;
  watchTimer?.unref?.();

  return {
    name,
    base: `/cell/${name}`,
    cell,
    decl,
    ...(cell.manifest.ui ? { ui: cell.manifest.ui } : {}),
    handle,
    refresh: () => runWorkflow({ source: "serve", reason: "refresh" }),
    attach: (res) => clients.add(res),
    detach: (res) => clients.delete(res),
    clients,
    stop: () => {
      if (watchTimer) clearInterval(watchTimer);
      for (const c of clients) c.end();
      clients.clear();
    },
  };
}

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

  // Group first, then order. `order` is only meaningful inside a group: two cartridges written by
  // different people both call themselves order = 1, and sorting on it alone sent `/` to the картотека
  // instead of the console overview. "core" comes first because that is what it means.
  const groupRank = (g?: string): number => (g === "core" ? 0 : g === undefined ? 1 : 2);

  /** The nav, ordered. Built from mounts, so a tab cannot open a page nobody serves. */
  const nav = (): { name: string; tab: string; icon?: string; group?: string; url: string }[] =>
    mounts
      .filter((m) => m.ui)
      .sort(
        (a, b) =>
          groupRank(a.ui!.group) - groupRank(b.ui!.group) ||
          (a.ui!.order ?? 99) - (b.ui!.order ?? 99) ||
          a.name.localeCompare(b.name),
      )
      .map((m) => ({ name: m.name, tab: m.ui!.tab, ...(m.ui!.icon ? { icon: m.ui!.icon } : {}), ...(m.ui!.group ? { group: m.ui!.group } : {}), url: `${m.base}/` }));

  // One journal poll for the whole door. Twelve windows used to mean twelve polls of the same file.
  let seen = o.journal.readRaw().length;
  const sseTimer = setInterval(() => {
    let events: StepEvent[];
    try {
      events = o.journal.readRaw();
    } catch {
      return; // a half-written journal line is a next-tick problem, not a crash
    }
    if (events.length <= seen) {
      if (events.length < seen) seen = events.length; // the journal was rotated or pruned
      return;
    }
    const fresh = events.slice(seen);
    seen = events.length;
    for (const m of mounts) {
      if (!m.clients.size) continue;
      for (const e of fresh) {
        const line = `data: ${JSON.stringify(e)}\n\n`;
        for (const c of m.clients) c.write(line);
      }
    }
  }, o.ssePollMs ?? 500);
  sseTimer.unref?.();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/_health" && !readAllowed(req, o.readPassword)) return refuseRead(res);
    void (async () => {
      if (url.pathname === "/_metrics") {
        // Read-only, like the pages and `/_health`, and behind the same loopback. It exposes nothing a
        // scraper could not read off the console; what it buys is that nobody has to be looking.
        send(
          res,
          200,
          METRICS_CONTENT_TYPE,
          renderMetrics({
            cells: mounts.map((m) => ({ name: m.name, enabled: m.cell.enabled, ...(m.cell.manifest.max_runs_per_hour !== undefined ? { maxRunsPerHour: m.cell.manifest.max_runs_per_hour } : {}) })),
            journal: o.journal,
            ...(o.delivery ? { delivery: o.delivery } : {}),
            ...(o.budget ? { budget: o.budget } : {}),
            nowMs: o.clock.now(),
            ...(o.version !== undefined ? { version: o.version } : {}),
          }),
        );
        return;
      }
      if (url.pathname === "/_cells") {
        // The list of ACTIVE cells, which nothing could answer before: a registry says what was
        // declared, and this says what is running and answering right now.
        send(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({
            cells: mounts.map((m) => ({
              name: m.name,
              base: m.base,
              enabled: m.cell.enabled,
              routes: m.decl.routes.map((r) => ({ path: r.path, kind: r.kind })),
              ...(m.ui ? { ui: m.ui } : {}),
              ...(o.delivery ? { backlog: o.delivery.depth(m.name), dead: o.delivery.deadCount(m.name) } : {}),
            })),
            nav: nav(),
          }),
        );
        return;
      }
      if (url.pathname === "/" || url.pathname === "") {
        const first = nav()[0];
        if (!first) {
          send(res, 200, "text/plain; charset=utf-8", "no cell with a window is mounted here");
          return;
        }
        res.writeHead(302, { location: first.url });
        res.end();
        return;
      }
      // /cell/<name>/rest… — the only shape a window is reachable through
      const m = /^\/cell\/([^/]+)(\/.*)?$/.exec(url.pathname);
      const mount = m ? byName.get(decodeURIComponent(m[1]!)) : undefined;
      if (!mount) {
        send(res, 404, "text/plain; charset=utf-8", `nothing is mounted at ${url.pathname}\n\nmounted:\n${mounts.map((x) => `  ${x.base}/`).join("\n") || "  (nothing)"}\n`);
        return;
      }
      await mount.handle(req, res, m![2] || "/", url.searchParams);
    })().catch((e) => {
      // A page must never be able to take the door down: one route throwing is one 500.
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", e instanceof Error ? e.message : String(e));
      else res.end();
    });
  });

  for (const mount of mounts) {
    if (o.snapshot ?? mount.decl.snapshot) {
      const receipt = await mount.refresh();
      log(`  · ${mount.name}: boot snapshot ${receipt.status}`);
    }
  }

  const port = consolePort(o);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const actual = (server.address() as { port: number }).port;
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
      clearInterval(sseTimer);
      for (const mount of mounts) mount.stop();
      // `server.close()` waits for every socket, and a browser holds keep-alive sockets open for
      // minutes. Idle ones go first so a graceful stop is graceful; anything still hanging on after a
      // second is not going to finish, and a shutdown that never returns is worse than a cut connection.
      server.closeIdleConnections?.();
      const grace = setTimeout(() => server.closeAllConnections?.(), 1000);
      grace.unref?.();
      await new Promise<void>((done) => server.close(() => done()));
      clearTimeout(grace);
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

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://socket");
    const m = /^\/cell\/([^/]+)(\/.*)?$/.exec(url.pathname);
    void (async () => {
      if (!m || decodeURIComponent(m[1]!) !== mount.name) {
        send(res, 404, "text/plain; charset=utf-8", `this socket serves ${mount.base}/ and nothing else`);
        return;
      }
      await mount.handle(req, res, m[2] || "/", url.searchParams);
    })().catch((e) => {
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", e instanceof Error ? e.message : String(e));
      else res.end();
    });
  });

  // the journal poll that feeds this cell's SSE clients — one per process now, which is what a process is for
  let seen = o.journal.readRaw().length;
  const sseTimer = setInterval(() => {
    let events: StepEvent[];
    try {
      events = o.journal.readRaw();
    } catch {
      return;
    }
    if (events.length <= seen) {
      if (events.length < seen) seen = events.length;
      return;
    }
    const fresh = events.slice(seen);
    seen = events.length;
    if (!mount.clients.size) return;
    for (const e of fresh) {
      const line = `data: ${JSON.stringify(e)}\n\n`;
      for (const c of mount.clients) c.write(line);
    }
  }, o.ssePollMs ?? 500);
  sseTimer.unref?.();

  if (o.snapshot ?? mount.decl.snapshot) {
    const receipt = await mount.refresh();
    log(`  · boot snapshot ${receipt.status}`);
  }
  await new Promise<void>((done) => server.listen(o.socketPath, done));
  // 0600: a window on a socket is reachable by this user and nobody else, which a loopback port never was
  chmodSync(o.socketPath, 0o600);
  log(`  📡 ${mount.base}/ on ${o.socketPath} (0600)`);

  return {
    port: 0,
    server,
    mounts: [mount],
    refresh: () => mount.refresh(),
    close: async () => {
      clearInterval(sseTimer);
      mount.stop();
      server.closeIdleConnections?.();
      const grace = setTimeout(() => server.closeAllConnections?.(), 1000);
      grace.unref?.();
      await new Promise<void>((done) => server.close(() => done()));
      clearTimeout(grace);
      rmSync(o.socketPath, { force: true });
    },
  };
}

export interface DoorOptions {
  /** every route but /_health asks for this when set — see readAllowed */
  readPassword?: string;
  instanceRoot: string;
  /** every cell that declares a window, with its tab — the nav is still a projection of manifests */
  cells: { name: string; ui?: { tab: string; group?: string; icon?: string; order?: number } }[];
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
  const groupRank = (g?: string): number => (g === "core" ? 0 : g === undefined ? 1 : 2);

  const reachable = (): { name: string; socketPath: string; ui?: DoorOptions["cells"][number]["ui"] }[] =>
    o.cells
      .map((c) => ({ ...c, socketPath: socketPathFor(o.instanceRoot, c.name) }))
      .filter((c) => existsSync(c.socketPath))
      .sort((a, b) => groupRank(a.ui?.group) - groupRank(b.ui?.group) || (a.ui?.order ?? 99) - (b.ui?.order ?? 99) || a.name.localeCompare(b.name));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/_health" && !readAllowed(req, o.readPassword)) return refuseRead(res);
    const up = reachable();
    if (url.pathname === "/_metrics") {
      if (!o.metrics) {
        send(res, 503, "text/plain; charset=utf-8", "this door was started without the stores, so it can measure nothing. A page of zeroes would be a lie.\n");
        return;
      }
      send(
        res,
        200,
        METRICS_CONTENT_TYPE,
        renderMetrics({
          // Every cell the instance knows, not just the ones with a window: a worker with no page is
          // exactly the cell whose backlog nobody would otherwise see.
          cells: o.allCells ?? o.cells.map((c) => ({ name: c.name })),
          journal: o.metrics.journal,
          ...(o.metrics.delivery ? { delivery: o.metrics.delivery } : {}),
          ...(o.metrics.budget ? { budget: o.metrics.budget } : {}),
          nowMs: o.metrics.clock.now(),
          instanceRoot: o.instanceRoot, // the door is the one process that always knows where the instance is
          ...(o.metrics.version !== undefined ? { version: o.metrics.version } : {}),
        }),
      );
      return;
    }
    if (url.pathname === "/_cells") {
      send(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          // What is RUNNING and answering, which is the only honest answer to "which cells are up" once a
          // cell can be a process that died.
          cells: up.map((c) => ({ name: c.name, base: `/cell/${c.name}`, socket: c.socketPath, ...(c.ui ? { ui: c.ui } : {}) })),
          missing: o.cells.filter((c) => !up.some((u) => u.name === c.name)).map((c) => c.name),
          nav: up.filter((c) => c.ui).map((c) => ({ name: c.name, tab: c.ui!.tab, ...(c.ui!.icon ? { icon: c.ui!.icon } : {}), url: `/cell/${c.name}/` })),
        }),
      );
      return;
    }
    if (url.pathname === "/" || url.pathname === "") {
      const first = up.find((c) => c.ui);
      if (!first) {
        send(res, 200, "text/plain; charset=utf-8", "no cell with a window is running here — check: systemctl --user status 'stem-cell-cell@*'");
        return;
      }
      res.writeHead(302, { location: `/cell/${first.name}/` });
      res.end();
      return;
    }
    const m = /^\/cell\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const target = m ? up.find((c) => c.name === decodeURIComponent(m[1]!)) : undefined;
    if (!target) {
      send(res, 404, "text/plain; charset=utf-8", `nothing is running at ${url.pathname}\n\nrunning:\n${up.map((c) => `  /cell/${c.name}/`).join("\n") || "  (nothing)"}\n`);
      return;
    }
    // Forward the request verbatim: same path, same method, same headers. The cell's own handler answers, so
    // a page cannot tell whether it was reached through this door or directly.
    const upstream = request({ socketPath: target.socketPath, path: req.url ?? "/", method: req.method ?? "GET", headers: req.headers }, (up2) => {
      res.writeHead(up2.statusCode ?? 502, up2.headers);
      up2.pipe(res);
    });
    upstream.on("error", (e) => {
      // A socket file that exists but refuses is a copy that died between the listing and the request. Say
      // that, rather than a generic 500 that sends somebody reading the wrong log.
      if (!res.headersSent) send(res, 502, "text/plain; charset=utf-8", `${target.name} has a socket but is not answering: ${e.message}`);
      else res.end();
    });
    req.pipe(upstream);
  });

  const port = consolePort(o);
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const actual = (server.address() as { port: number }).port;
  const up = reachable();
  log(`  📡 one door → http://127.0.0.1:${actual} · proxying to ${up.length} of ${o.cells.length} window(s)`);
  for (const c of o.cells) log(`      ${`/cell/${c.name}/`.padEnd(28)} ${up.some((u) => u.name === c.name) ? "running" : "not running"}`);

  return {
    port: actual,
    server,
    close: async () => {
      server.closeIdleConnections?.();
      const grace = setTimeout(() => server.closeAllConnections?.(), 1000);
      grace.unref?.();
      await new Promise<void>((done) => server.close(() => done()));
      clearTimeout(grace);
    },
  };
}

/** The reserved paths, re-exported so a manifest test does not have to know where they are declared. */
export { RESERVED_SERVE_PATHS };
