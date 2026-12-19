#!/usr/bin/env tsx
// GitHub → Stem Cell.
//
// GitHub signs every webhook with HMAC-SHA256 (`X-Hub-Signature-256`) and cannot send the console's bearer
// token, so a hook cannot call a worker's route directly. This relay stands in front: it checks the signature,
// keeps only the events it was told to pass, and forwards the body to one worker route with the token and
// `Idempotency-Key: github:<X-GitHub-Delivery>`. GitHub redelivers on timeouts and on a manual "Redeliver";
// the key makes a second copy a "duplicate" instead of a second run (invariant 5).
//
// It is not a worker: it holds no state, writes nothing and decides nothing. The worker behind it does the
// work, and everything it reads is data (invariant 10).
//
// First written by a clean-room agent on 2026-12-19 while setting up "push → CHANGELOG" on a bare Debian box;
// this is that relay, tested and without the bearer bypass it also accepted.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** GitHub caps a payload at 25 MB; a push is a few KB. Anything near this is not a push we want. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DELIVERY = /^[A-Za-z0-9-]{1,128}$/;

/** The header GitHub would send for this body. Also what `sign` prints, so a test can be a plain curl. */
export function signature(secret: string, body: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
}

export function verify(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const offered = Buffer.from(header);
  const expected = Buffer.from(signature(secret, body));
  return offered.length === expected.length && timingSafeEqual(offered, expected);
}

export interface RelayOptions {
  /** the webhook secret set in the repository's Settings → Webhooks */
  secret: string;
  /** the worker route to POST to, e.g. http://127.0.0.1:8899/cell/github-push/push */
  target: string;
  /** STEM_CELL_CONSOLE_TOKEN; omit only when the console runs with STEM_CELL_CONSOLE_OPEN=1 */
  token?: string;
  /** events passed on; others are answered 202 "ignored" so GitHub does not retry them. `ping` is always answered. */
  events: string[];
  /** the path GitHub calls; default /github */
  path?: string;
}

type Reply = { status: number; body: Record<string, unknown> };

/** One request, start to answer. Kept apart from the server so a test needs no sockets for the rules. */
export async function relay(o: RelayOptions, req: { method?: string | undefined; url?: string | undefined; headers: IncomingMessage["headers"]; body: Buffer }): Promise<Reply> {
  if ((req.url ?? "").split("?")[0] !== (o.path ?? "/github")) return { status: 404, body: { error: "not found" } };
  if (req.method !== "POST") return { status: 405, body: { error: "POST only" } };
  const sig = req.headers["x-hub-signature-256"];
  if (!verify(o.secret, req.body, typeof sig === "string" ? sig : undefined)) return { status: 401, body: { error: "bad or missing X-Hub-Signature-256" } };

  const event = String(req.headers["x-github-event"] ?? "");
  if (event === "ping") return { status: 200, body: { status: "pong" } };
  if (!o.events.includes(event)) return { status: 202, body: { status: "ignored", event } };
  const delivery = req.headers["x-github-delivery"];
  if (typeof delivery !== "string" || !DELIVERY.test(delivery)) return { status: 400, body: { error: "missing or odd X-GitHub-Delivery" } };

  let payload: unknown;
  try {
    payload = JSON.parse(req.body.toString("utf8"));
  } catch {
    return { status: 400, body: { error: "body is not JSON (set the hook's content type to application/json)" } };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { status: 400, body: { error: "body is not a JSON object" } };

  let res: Response;
  try {
    res = await fetch(o.target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `github:${delivery}`,
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      },
      body: JSON.stringify({ ...(payload as Record<string, unknown>), github: { event, delivery } }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return { status: 502, body: { error: `Stem Cell did not answer: ${e instanceof Error ? e.message : String(e)}` } };
  }
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { status: "error", error: text.trim().slice(0, 500) };
  }
  // A redelivery is not a failure: GitHub should see 200 and stop retrying.
  if (res.status === 429 && /already seen/.test(String(body.error ?? ""))) return { status: 200, body: { status: "duplicate", delivery } };
  return { status: res.status, body };
}

export function createRelay(o: RelayOptions): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) over = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      const done = (r: Reply): void => {
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.body) + "\n");
      };
      if (over) return done({ status: 413, body: { error: `body over ${MAX_BODY_BYTES} bytes` } });
      relay(o, { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }).then(done, (e: unknown) =>
        done({ status: 500, body: { error: e instanceof Error ? e.message : String(e) } }),
      );
    });
  });
}

const HELP = `github-relay — GitHub webhooks into one Stem Cell worker route

  GITHUB_WEBHOOK_SECRET=<secret> STEM_CELL_CONSOLE_TOKEN=<token> \\
    npx tsx scripts/github-relay.ts --to /cell/<worker>/<path> [--events push,pull_request] [--port 8790] [--host 127.0.0.1]

  --to       a worker route (kind "invoke" or "emit") on this machine's console, or a full URL
  --events   GitHub events to pass on (default: push); ping is always answered
  --host     default 127.0.0.1; put a TLS proxy in front, or pass 0.0.0.0 on purpose
  GitHub:    Payload URL https://<your host>/github, Content type application/json, the same secret

  npx tsx scripts/github-relay.ts sign <file>   print the X-Hub-Signature-256 for a body, for a test with curl`;

async function main(argv: string[]): Promise<number> {
  const flag = (n: string): string | undefined => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    console.error("GITHUB_WEBHOOK_SECRET is not set — it is the secret from the hook's settings on GitHub\n\n" + HELP);
    return 2;
  }
  if (argv[0] === "sign") {
    if (!argv[1]) throw new Error("sign <file>");
    console.log(signature(secret, readFileSync(argv[1])));
    return 0;
  }
  const to = flag("to");
  if (!to) {
    console.error("--to is missing: the worker route to forward to, e.g. --to /cell/github-push/push\n\n" + HELP);
    return 2;
  }
  const consolePort = Number(process.env.STEM_CELL_CONSOLE_PORT) || 8899;
  const target = /^https?:\/\//.test(to) ? to : `http://127.0.0.1:${consolePort}${to.startsWith("/") ? "" : "/"}${to}`;
  const port = Number(flag("port") ?? 8790);
  const host = flag("host") ?? "127.0.0.1";
  const events = (flag("events") ?? "push").split(",").map((e) => e.trim()).filter(Boolean);
  const server = createRelay({ secret, target, events, ...(process.env.STEM_CELL_CONSOLE_TOKEN ? { token: process.env.STEM_CELL_CONSOLE_TOKEN } : {}) });
  await new Promise<void>((ok) => server.listen(port, host, ok));
  console.log(`github-relay on http://${host}:${port}/github → ${target} · events: ${events.join(", ")}`);
  await new Promise<void>((done) => {
    const stop = (): void => void server.close(() => done());
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`✗ ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
