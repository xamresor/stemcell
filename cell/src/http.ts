// What every door shares: reading a request, answering it, and closing down without hanging.
//
// Three servers live on top of this — the console, one cell's socket and the proxying door — and each used
// to carry its own copy of the parts below. Two of the copies had the same hole: they parsed the address
// outside any try, so one request for `//` ended the whole process, before the password was even asked for
// (found 2026-12-22). There is one entrance now, and nothing a caller sends can throw past it.
import { createHash, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, resolve, sep } from "node:path";
import type { JournalPort, StepEvent } from "@stem-cell/medium";
import { RUN_KIND } from "./run-line.js";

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

/** Constant-time comparison of two secrets of any length. */
const sameSecret = (offered: string, expected: string): boolean => {
  const digest = (v: string): Buffer => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(offered), digest(expected));
};

const bearerOf = (req: IncomingMessage): string | undefined => {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
};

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
  let offered = bearerOf(req) ?? "";
  if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    offered = decoded.slice(decoded.indexOf(":") + 1);
  }
  return sameSecret(offered, password);
}

export function refuseRead(res: ServerResponse): void {
  res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Basic realm="stem-cell", charset="UTF-8"' });
  res.end("this console asks for its password (STEM_CELL_CONSOLE_PASSWORD on the machine that runs it)\n");
}

/** May this request use a route that acts? Only the token opens it; an absent token is the caller's to judge. */
export const actionAllowed = (req: IncomingMessage, token: string): boolean => sameSecret(bearerOf(req) ?? "", token);

/**
 * Did a page of some OTHER site send this?
 *
 * With `STEM_CELL_CONSOLE_OPEN=1` the acting routes ask for nothing, and 127.0.0.1 is no protection from the
 * owner's own browser: any page open in it can POST here without reading the answer. A browser says where a
 * request came from, so that much is refused. A script sends neither header and is not affected.
 */
export function fromAnotherSite(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site !== "same-origin" && site !== "none";
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    return new URL(origin).host !== req.headers.host;
  } catch {
    return true; // "null" and anything else that names no site
  }
}

/**
 * `Prefer: respond-async, wait=7` (RFC 7240): for how many milliseconds this caller can wait for a run. Undefined = to
 * the end. The sender of a webhook hangs up after some seconds, and a worker that asks a model takes longer.
 */
export function patienceOf(req: IncomingMessage): number | undefined {
  const asked = [req.headers.prefer ?? []].flat().join(",");
  if (!/(^|[,\s])respond-async([,;\s]|$)/i.test(asked)) return undefined;
  return 1000 * Math.min(600, Number(/(?:^|[,\s])wait\s*=\s*(\d+(?:\.\d+)?)/i.exec(asked)?.[1] ?? 0));
}

export const contentTypeFor = (path: string, override?: string): string =>
  override ?? CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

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

/**
 * Read a body, stopping at the cap.
 *
 * It PAUSES rather than destroying the request, because destroying it takes the answer with it: the
 * caller sees a dropped connection instead of "your body was too big", which is the least helpful
 * possible way to say no. The socket is closed after the 413 has actually gone out.
 */
export const readBody = (req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> =>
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

export const send = (res: ServerResponse, code: number, type: string, body: string): void => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

export const sendText = (res: ServerResponse, code: number, body: string): void => send(res, code, "text/plain; charset=utf-8", body);
export const sendJson = (res: ServerResponse, code: number, value: unknown): void => send(res, code, "application/json; charset=utf-8", JSON.stringify(value));

export type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

/** The one entrance. An address that does not parse is a 400, a route that throws is one 500, and the door stays up. */
export function openServer(handler: Handler): Server {
  return createServer((req, res) => {
    void (async () => {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
        decodeURIComponent(url.pathname);
      } catch {
        sendText(res, 400, "that address does not parse");
        return;
      }
      await handler(req, res, url);
    })().catch((e: unknown) => {
      if (!res.headersSent) sendText(res, 500, e instanceof Error ? e.message : String(e));
      else res.end();
    });
  });
}

/** `/cell/<name>/rest…` — the only shape a window is reachable through. */
export function cellPath(pathname: string): { name: string; rest: string } | undefined {
  const m = /^\/cell\/([^/]+)(\/.*)?$/.exec(pathname);
  return m ? { name: decodeURIComponent(m[1]!), rest: m[2] || "/" } : undefined;
}

/** Listen, and say which port it became. A port that is taken is an error the caller sees, not an uncaught one. */
export async function listen(server: Server, at: { port: number; host?: string } | { socketPath: string }): Promise<number> {
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    const ready = (): void => {
      server.off("error", fail);
      done();
    };
    if ("port" in at) server.listen(at.port, at.host ?? "127.0.0.1", ready);
    else server.listen(at.socketPath, ready);
  });
  return "port" in at ? (server.address() as AddressInfo).port : 0;
}

/**
 * `server.close()` waits for every socket, and a browser holds keep-alive sockets open for minutes. Idle ones
 * go first so a graceful stop is graceful; anything still hanging on after a second is not going to finish,
 * and a shutdown that never returns is worse than a cut connection.
 */
export async function shutDown(server: Server): Promise<void> {
  server.closeIdleConnections();
  const grace = setTimeout(() => server.closeAllConnections(), 1000);
  grace.unref();
  await new Promise<void>((done) => server.close(() => done()));
  clearTimeout(grace);
}

/**
 * Feed new journal events to whoever is listening. One poll per process, however many pages are open.
 *
 * It asks the store only for what is new. Reading the whole journal twice a second was cheap on the first day
 * and, at a hundred thousand events, half a processor core per process with nobody watching.
 */
export function followJournal(journal: JournalPort, pollMs: number, listeners: () => Iterable<ServerResponse>): () => void {
  let lastTs = journal.readRaw({ limit: 1 }).at(-1)?.ts ?? "";
  // Several events can share one millisecond, so the place is a time AND how many of that time were sent.
  let sentAtLast = lastTs ? since(journal, lastTs).filter((e) => e.ts === lastTs).length : 0;
  const timer = setInterval(() => {
    let recent: StepEvent[];
    try {
      recent = since(journal, lastTs);
    } catch {
      return; // a half-written journal line is a next-tick problem, not a crash
    }
    const fresh = [...recent.filter((e) => e.ts === lastTs).slice(sentAtLast), ...recent.filter((e) => e.ts > lastTs)];
    if (!fresh.length) return;
    lastTs = fresh.reduce((max, e) => (e.ts > max ? e.ts : max), lastTs);
    sentAtLast = recent.filter((e) => e.ts === lastTs).length;
    const lines = fresh.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    for (const res of listeners()) res.write(lines);
  }, pollMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Steps and trouble codes. The line of a finished run is left out: a page takes whatever comes for a step. */
const since = (journal: JournalPort, ts: string): StepEvent[] => journal.readRaw(ts ? { since: ts } : undefined).filter((e) => e.ts >= ts && e.kind !== RUN_KIND);
