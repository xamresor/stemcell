// One question over HTTP: JSON there, and whatever comes back.
//
// Plain `node:http` and not `fetch`: that one gives up when no answer has begun after five minutes, and a big model on a
// small machine may take longer. A redirect is not followed: the request may carry a key, and the owner gave the key to
// one address. And every question gets a connection of its own: one that was kept from the last question may be closed
// by the other side at that very moment, and then nobody knows whether the question arrived.
import { request as http, type IncomingHttpHeaders } from "node:http";
import { request as https } from "node:https";

export interface HttpAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  /** the answer as JSON, or undefined when it is not: something in between may answer with a page */
  json: unknown;
}

/** No answer. `sent` tells the two cases apart: nothing had left this machine yet, or nobody knows what the other side did. */
export class HttpFailure extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "HttpFailure";
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export interface AskOptions {
  signal: AbortSignal;
  /** nobody waits for the answer any more. Apart from `signal`: AbortSignal.any loses a timeout in some versions of node */
  gone?: AbortSignal | undefined;
  headers?: Record<string, string>;
  /** the longest answer that is read, in bytes */
  most?: number;
  /** looks at the answer while it comes in; true = this is enough, and the rest is not waited for */
  enough?: (part: string, headers: IncomingHttpHeaders) => boolean;
}

export const getJson = (url: string, o: AskOptions): Promise<HttpAnswer> => askHttp("GET", url, undefined, o);
export const postJson = (url: string, body: unknown, o: AskOptions): Promise<HttpAnswer> => askHttp("POST", url, JSON.stringify(body), o);

export function askHttp(method: string, url: string, body: string | undefined, o: AskOptions): Promise<HttpAnswer> {
  return new Promise((done, failed) => {
    const safe = url.startsWith("https:");
    let sent = false;
    const fail = (e: Error): void => failed(new HttpFailure(e.message || String((e as NodeJS.ErrnoException).code ?? "no reason given"), sent, e));
    const req = (safe ? https : http)(url, { method, agent: false, signal: o.signal, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...o.headers } }, (res) => {
      const parts: string[] = [];
      let bytes = 0;
      const answer = (): void => {
        const text = parts.join("");
        done({ status: res.statusCode ?? 0, headers: res.headers, text, json: parsed(text) });
      };
      res.setEncoding("utf8").on("data", (d: string) => {
        parts.push(d);
        bytes += Buffer.byteLength(d);
        if (o.most !== undefined && bytes > o.most) return void res.destroy(new Error(`the answer is longer than ${Math.round(o.most / 1024 / 1024)} MB`));
        if (!o.enough?.(d, res.headers)) return;
        answer();
        res.destroy();
      });
      res.on("error", fail);
      res.on("end", answer);
    });
    req.on("socket", (s) => s.once(safe ? "secureConnect" : "connect", () => (sent = true)));
    req.on("error", fail);
    const nobodyWaits = (): void => void req.destroy(new Error("nobody waits for the answer any more"));
    if (o.gone?.aborted) nobodyWaits();
    o.gone?.addEventListener("abort", nobodyWaits, { once: true });
    req.once("close", () => o.gone?.removeEventListener("abort", nobodyWaits));
    req.end(body);
  });
}

/** This machine, or one in the same house: an address that means nothing outside. */
export function isNear(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || /^f[cd][0-9a-f]{2}:/.test(h) || /\.(?:local|lan|internal|home\.arpa)$/.test(h)) return true;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!ip) return !/[.:]/.test(h); // a bare name is only known in its own network
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}
