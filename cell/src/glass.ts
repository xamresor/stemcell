// The glass door: people the owner names look at the pages they were given, and can change nothing.
//
// WHY (2026-12-23, asked for by the owner). The working door answers this machine only, and whoever reaches it may act.
// A partner, a bookkeeper or a client wants to see on their own phone what the workers have done, and must not be able
// to press anything.
//
// It is a second door and not a mode of the first, so nothing here can be switched on over there by mistake. Behind it
// stands the working door: it is asked for one page at a time, always with GET, with the owner's password and none of
// the visitor's headers. So everybody sees the page the owner sees, and a worker needs no line of code for it.
//
// What a visitor has is a link with a key. The key is shown once and only its hash is kept, it ends by itself, and it
// opens the pages named with it. It is traded for a cookie at once, so it does not stay in the address line.
import { createHash, randomBytes } from "node:crypto";
import { request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { isNear, loadJson, saveJson, type ClockPort, type JournalPort } from "@stem-cell/medium";
import { cellPath, listen, openServer, sendJson, sendText, shutDown } from "./http.js";
import { RESERVED_SERVE_PATHS } from "./manifest.js";
import { VIEW_STEP } from "./projections.js";

export const VIEWERS_FILE = join("out", "config", "viewers.json");
export const DEFAULT_VIEW_PORT = 8898;
const COOKIE = "stemcell_view";
/** A page that looks after itself asks every few seconds. More than this is not a person. */
const MOST_A_MINUTE = 120;
const PAGE_TIMEOUT_MS = 60_000;

export interface Viewer {
  /** of the key in the link; the key itself is kept nowhere */
  hash: string;
  /** the workers whose pages this person may open; the first one is where the link leads */
  pages: string[];
  until: string;
  added: string;
}

const hashOf = (key: string): string => createHash("sha256").update(key).digest("hex");

export const readViewers = (instanceRoot: string): Record<string, Viewer> => loadJson<Record<string, Viewer>>(join(instanceRoot, VIEWERS_FILE), {});

/** Returns the key, for the one time it can be shown. A second link for the same name ends the first. */
export function addViewer(instanceRoot: string, name: string, pages: string[], untilMs: number, nowMs: number): string {
  const key = randomBytes(24).toString("base64url");
  const viewer: Viewer = { hash: hashOf(key), pages, until: new Date(untilMs).toISOString(), added: new Date(nowMs).toISOString() };
  saveJson(join(instanceRoot, VIEWERS_FILE), { ...readViewers(instanceRoot), [name]: viewer });
  return key;
}

export function removeViewer(instanceRoot: string, name: string): boolean {
  const { [name]: gone, ...rest } = readViewers(instanceRoot);
  if (gone) saveJson(join(instanceRoot, VIEWERS_FILE), rest);
  return gone !== undefined;
}

export interface GlassOptions {
  instanceRoot: string;
  clock: ClockPort;
  journal: JournalPort;
  /** the working door behind it */
  door: { port: number; password?: string };
  /** 0 lets the system pick, for tests */
  port?: number;
  log?: (line: string) => void;
  /** is this address one of the same network? For tests; the real one is `nearby` */
  near?: (ip: string | undefined) => boolean;
}

const nearby = (ip: string | undefined): boolean => ip !== undefined && isNear(ip.replace(/^::ffff:/, ""));

type Visitor = Viewer & { name: string };

export async function serveGlass(o: GlassOptions): Promise<{ port: number; server: Server; close: () => Promise<void> }> {
  const near = o.near ?? nearby;
  const looked = new Map<string, number>();
  const minute = new Map<string, { from: number; asked: number }>();

  const visitorWith = (key: string | undefined): Visitor | undefined => {
    if (!key) return undefined;
    const hash = hashOf(key);
    // read again every time, so that a link taken back is dead at once
    const [name, v] = Object.entries(readViewers(o.instanceRoot)).find(([, x]) => x.hash === hash) ?? [];
    return name !== undefined && v && Date.parse(v.until) > o.clock.now() ? { ...v, name } : undefined;
  };

  const tooMany = (name: string): boolean => {
    const now = o.clock.now();
    const last = minute.get(name);
    const m = last && now - last.from < 60_000 ? last : { from: now, asked: 0 };
    m.asked++;
    minute.set(name, m);
    return m.asked > MOST_A_MINUTE;
  };

  /** One line an hour for each person and page: the owner wants to know who looks, not how often they click. */
  const noteLook = (who: Visitor, page: string): void => {
    const now = o.clock.now();
    const id = `${who.name}:${page}`;
    if (now - (looked.get(id) ?? -Infinity) < 3_600_000) return;
    looked.set(id, now);
    o.journal.append({ runId: `view:${id}:${now}`, cell: page, step: VIEW_STEP, executor: "code", ms: 0, outputHash: "", status: "ok", note: `${who.name} looked at it through the glass door` });
  };

  const server = openServer(async (req, res, url) => {
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    // Plain http, so never over the internet: a server on this machine that speaks https may stand in front of it.
    if (!near(req.socket.localAddress) || !near(req.socket.remoteAddress)) return sendText(res, 403, "this window answers its own network only. From outside, put a server with https on this machine in front of it\n");
    if (req.method !== "GET" && req.method !== "HEAD") return sendText(res, 405, "here you can look, and change nothing. The owner acts at the working door\n");

    const link = /^\/view\/([\w-]+)$/.exec(url.pathname)?.[1];
    const who = visitorWith(link ?? cookieOf(req));
    if (!who) return sendText(res, 401, "this link does not work, or not any more. Please ask the owner for a new one\n");
    if (link) return letIn(req, res, link, Date.parse(who.until) - o.clock.now());
    if (tooMany(who.name)) return sendText(res, 429, "too many questions in one minute. Wait a little\n");

    const pages = who.pages.map((p) => `/cell/${p}/`);
    if (url.pathname === "/") return void res.writeHead(302, { location: pages[0] ?? "/" }).end();
    if (url.pathname === "/_cells") return sendJson(res, 200, onlyFor(who, await ask(o.door, "/_cells")));

    const target = cellPath(url.pathname);
    const reserved = (RESERVED_SERVE_PATHS as readonly string[]).includes(target?.rest ?? "");
    // The stream carries every worker's journal. "No content" is the one answer after which a browser stops asking.
    if (target && who.pages.includes(target.name) && target.rest === "/events") return void res.writeHead(204).end();
    if (!target || !who.pages.includes(target.name) || reserved) return sendText(res, 404, `this is not one of your pages. They are:\n${pages.map((p) => `  ${p}`).join("\n")}\n`);
    noteLook(who, target.name);
    await passOn(o.door, `${url.pathname}${url.search}`, req, res, who.pages);
  });

  const port = await listen(server, { port: o.port ?? DEFAULT_VIEW_PORT, host: "0.0.0.0" });
  (o.log ?? console.log)(`  🪟 the glass door is open on port ${port}: people with a link may look, and change nothing`);
  return { port, server, close: () => shutDown(server) };
}

const cookieOf = (req: IncomingMessage): string | undefined => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1];

function letIn(req: IncomingMessage, res: ServerResponse, key: string, lifeMs: number): void {
  // Lax and not Strict: the link is opened from a letter or a chat, and Strict would lose the cookie on that first step
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.writeHead(302, { location: "/", "set-cookie": `${COOKIE}=${key}; Path=/; Max-Age=${Math.floor(lifeMs / 1000)}; HttpOnly; SameSite=Lax${secure}` });
  res.end();
}

/** What is running, as far as this person may know it. */
function onlyFor(who: Viewer, answer: unknown): unknown {
  const { cells = [], nav = [] } = (answer ?? {}) as { cells?: { name: string; socket?: string }[]; nav?: { name: string }[] };
  const mine = (x: { name: string }): boolean => who.pages.includes(x.name);
  return { cells: cells.filter(mine).map(({ socket: _notYours, ...c }) => c), nav: nav.filter(mine), missing: [] };
}

function toDoor(door: GlassOptions["door"], path: string, accept: string | undefined): ReturnType<typeof request> {
  const headers = { ...(accept ? { accept } : {}), ...(door.password ? { authorization: `Bearer ${door.password}` } : {}) };
  return request({ host: "127.0.0.1", port: door.port, path, method: "GET", headers, timeout: PAGE_TIMEOUT_MS });
}

const ask = (door: GlassOptions["door"], path: string): Promise<unknown> =>
  new Promise((done, failed) => {
    const req = toDoor(door, path, "application/json");
    req.on("response", (r) => {
      let text = "";
      r.on("data", (d: Buffer) => (text += d.toString()));
      r.on("end", () => {
        try {
          done(JSON.parse(text));
        } catch {
          failed(new Error("the working door did not say what is running"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", failed);
    req.end();
  });

/** The owner's pages link to each other. A link this person cannot follow becomes plain text, and a tab goes away. */
function withoutDeadLinks(html: string, pages: string[]): string {
  const mine = pages.map((p) => `:not([href^="/cell/${p}/"])`).join("");
  return html.replace("</head>", `<style>a[href^="/cell/"]${mine}{pointer-events:none;color:inherit;text-decoration:none}a.nav[href^="/cell/"]${mine}{display:none}</style></head>`);
}

const passOn = (door: GlassOptions["door"], path: string, req: IncomingMessage, res: ServerResponse, pages: string[]): Promise<void> =>
  new Promise((done) => {
    const upstream = toDoor(door, path, req.headers.accept);
    const sorry = (why: string): void => {
      if (!res.headersSent) sendText(res, 502, `this page cannot be shown now: ${why}\n`);
      else res.end();
      done();
    };
    upstream.on("response", (r) => {
      if (r.statusCode === 401) {
        r.resume();
        return sorry("the working door asks for a password this window was not given (STEM_CELL_CONSOLE_PASSWORD)");
      }
      // what the working door says to its owner about a failure is not for everybody
      if (r.statusCode !== 200) {
        r.resume();
        return sorry(r.statusCode === 404 ? "its worker is switched off, or it has no such page" : `its worker answered ${r.statusCode}`);
      }
      const type = r.headers["content-type"] ?? "application/octet-stream";
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      r.on("end", done);
      if (!type.startsWith("text/html")) return void r.pipe(res);
      let html = "";
      r.setEncoding("utf8").on("data", (part: string) => (html += part));
      r.on("end", () => res.end(withoutDeadLinks(html, pages)));
    });
    upstream.on("timeout", () => upstream.destroy(new Error("it takes too long")));
    upstream.on("error", (e: NodeJS.ErrnoException) => sorry(e.code === "ECONNREFUSED" ? "the workers' pages are not running" : e.message));
    res.on("close", () => upstream.destroy());
    upstream.end();
  });
