// One cell's window: its declared routes, its snapshot, its watch timer. The socket belongs to serve.ts.
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { BudgetPort, ClockPort, DeliveryPort, JournalPort } from "@stem-cell/medium";
import { interpolate } from "./executors.js";
import { MAX_BODY_BYTES, actionAllowed, contentTypeFor, fromAnotherSite, patienceOf, readBody, safeJoin, sendJson, sendText } from "./http.js";
import type { ServeDecl, ServeRoute } from "./manifest.js";
import { VIEW_STEP } from "./projections.js";
import type { Cell, Receipt } from "./runtime.js";

/** How often a repeated view is worth one journal line. The "screen is on" signal, not an audit log. */
export const VIEW_DEBOUNCE_MS = 8_000;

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

/** Match a request path against the declared routes: exact first, then static prefixes, longest wins. */
export function matchRoute(routes: ServeRoute[], pathname: string): { route: ServeRoute; rest: string } | undefined {
  const exact = routes.find((r) => r.kind !== "static" && r.path === pathname);
  if (exact) return { route: exact, rest: "" };
  const prefixes = routes.filter((r) => r.kind === "static" && pathname.startsWith(r.path)).sort((a, b) => b.path.length - a.path.length);
  const hit = prefixes[0];
  return hit ? { route: hit, rest: pathname.slice(hit.path.length) } : undefined;
}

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
      sendText(res, 503, `${name}: nothing at ${route.path} yet — the workflow has not produced ${file}`);
      return;
    }
    res.writeHead(200, { "content-type": contentTypeFor(file, route.content_type), "cache-control": "no-store", "content-length": statSync(file).size });
    // a file that vanishes or cannot be read cuts this one answer short; it must not end the process
    pipeline(createReadStream(file), res, () => {});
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
      res.on("close", () => clients.delete(res));
      return;
    }
    if (url.pathname === "/_health") {
      // Liveness, not the landing gate's health report: what this socket can answer about itself
      // without opening a single file the cell owns.
      sendJson(res, 200, {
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
      });
      return;
    }

    const matched = matchRoute(decl.routes, url.pathname);
    if (!matched) {
      // Default-deny, same as effects: an undeclared path is not served, and the answer says what is.
      sendText(res, 404, `${name}: nothing is declared at ${url.pathname}\n\ndeclared:\n${[...decl.routes.map((r) => `  ${r.path} (${r.kind})`), ...(decl.sse ? ["  /events (sse)"] : []), "  /_health"].join("\n")}\n`);
      return;
    }
    const { route, rest } = matched;
    const wantsPost = route.kind === "invoke" || route.kind === "emit";
    if (wantsPost && method !== "POST") {
      // A GET that changes the world is the oldest mistake in HTTP; a link-preview fetcher would fire it.
      sendText(res, 405, `${route.path} builds an envelope — POST it`);
      return;
    }
    if (wantsPost) {
      if (o.actionToken) {
        if (!actionAllowed(req, o.actionToken)) {
          sendText(res, 401, `${route.path} does something, and this instance locks the routes that do: send Authorization: Bearer <STEM_CELL_CONSOLE_TOKEN>`);
          return;
        }
      } else if (!o.allowUnlockedActions) {
        // 403, not 401: no credential the caller could produce would help. Only the operator can.
        sendText(
          res,
          403,
          `${route.path} does something, and this instance has no console token, so the routes that act are closed.\n\n` +
            `Set STEM_CELL_CONSOLE_TOKEN to a secret and send it as Authorization: Bearer <token>,\n` +
            `or, if this machine has one owner and nobody to keep out, say so: STEM_CELL_CONSOLE_OPEN=1\n`,
        );
        return;
      } else if (fromAnotherSite(req)) {
        sendText(res, 403, `${route.path} does something, and this request came from a page of another site`);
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
        sendText(res, 400, `body must be a JSON object: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    // The caller's own key when it sent one — that is what makes a double-click harmless (invariant 5).
    const header = req.headers["idempotency-key"];
    const sentKey = (Array.isArray(header) ? header[0] : header)?.trim();
    if (!wantsPost && method !== "GET" && method !== "HEAD") {
      sendText(res, 405, `${route.path} is a read — GET it`);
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
          sendText(res, 400, "that path does not resolve inside the served directory");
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
          sendText(res, 503, `${name} declined this run: ${receipt.error ?? "refused"}`);
          return;
        }
        if (receipt.status === "failed") {
          sendText(res, 500, `${name} run ${receipt.runId} failed: ${receipt.error ?? "no reason recorded"}`);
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
          sendText(res, 500, "this window was opened without a way to reach the wire");
          return;
        }
        const key = sentKey || `${route.type}:${o.clock.now()}:${randomUUID()}`;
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
          sendJson(res, 202, { type: route.type, idempotencyKey: key, ...fan });
        } catch (e) {
          // A refusal from the wire is the caller's problem to see, not a 500 to be swallowed
          sendText(res, 400, e instanceof Error ? e.message : String(e));
        }
        return;
      }

      case "invoke": {
        // Without a caller's key we mint one, and a retry is then a second run by definition.
        const key = sentKey || `serve:${route.path}:${o.clock.now()}:${randomUUID()}`;
        // The manifest guarantees an invoke route names a consumed type, so there is nothing to guess.
        const routeType = route.type;
        const run = cell.invoke(
          { ...payload, source: "serve", path: url.pathname },
          { idempotencyKey: key, ...(routeType !== undefined ? { type: routeType } : {}) },
        );
        const patienceMs = patienceOf(req);
        if (patienceMs !== undefined) res.setHeader("preference-applied", "respond-async");
        const receipt = await (patienceMs === undefined ? run : Promise.race([run, sleep(patienceMs, undefined, { ref: false })]));
        if (!receipt) {
          // The message is in the queue and this process works on it. If that dies, the message comes back like any other.
          run.catch((e: unknown) => log(`  ✗ ${route.path} ${key}: ${e instanceof Error ? e.message : String(e)}`));
          sendJson(res, 202, { runId: key, status: "running", emitted: [] });
          return;
        }
        // ok and "a person must look" are both accepted work; only a refusal and a failure are the caller's news.
        // Work that waits in the queue is accepted too: told "refused", the caller sends it again and it runs twice.
        const status = receipt.deferred ? "deferred" : receipt.status;
        const code = status === "refused" ? 429 : receipt.status === "failed" ? 500 : 202;
        sendJson(res, code, { runId: receipt.runId, status, ...(receipt.error !== undefined ? { error: receipt.error } : {}), emitted: receipt.emitted });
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
  watchTimer?.unref();

  return {
    name,
    base: `/cell/${name}`,
    cell,
    decl,
    ...(cell.manifest.ui ? { ui: cell.manifest.ui } : {}),
    handle,
    refresh: () => runWorkflow({ source: "serve", reason: "refresh" }),
    clients,
    stop: () => {
      if (watchTimer) clearInterval(watchTimer);
      for (const c of clients) c.end();
      clients.clear();
    },
  };
}
