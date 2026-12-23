// step "send" — one bid, posted once, from the tradesman's own session; the outcome goes back as data.
//
// Every refusal is an answer, not a silence: a bid already placed, a session that died, a form that changed —
// each becomes `task.leads.bid_sent` with `ok: false` and a reason a person can act on, because the person who
// pressed «send» is waiting for exactly that message. The seen-store is written only after GetaPro said
// `posted=True`, so a failed post can be pressed again.
//
// A RETRY IS NOT A SECOND PRESS. The bid can land and the answer still get lost (the line drops, the process
// dies). The engine then runs the same request again, and "already sent" would tell the owner his bid failed
// while it stands on the site. So each job remembers which request is posting it: the same request finds its
// own bid and reports success, a new press finds somebody's bid and is refused.
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { formOf, readView, tomorrow } from "./bid.js";
import { readJson, writeJsonAtomic } from "./json-file.js";

export interface SendRequest {
  jobId: string;
  cost: number;
  /** the high end of a range — then the bid goes as «Cenu diapazons» */
  costTo?: number;
  message: string;
  title?: string;
  url?: string;
}

export interface Http {
  get(url: string): Promise<{ status: number; text: string }>;
  post(url: string, form: URLSearchParams, referer: string): Promise<{ status: number; location: string }>;
}

/** `timezone` is the organism's (config/organism.json); `timeZone` is this cell's own older key and wins. */
interface Config { origin?: string; timeZone?: string; timezone?: string; maxMessageChars?: number; userAgent?: string }

export function httpWith(cookie: string, userAgent: string): Http {
  const headers = { "user-agent": userAgent, cookie };
  return {
    async get(url) {
      const res = await fetch(url, { headers: { ...headers, "x-requested-with": "XMLHttpRequest" }, signal: AbortSignal.timeout(20_000) });
      return { status: res.status, text: await res.text() };
    },
    async post(url, form, referer) {
      const res = await fetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { ...headers, referer, origin: new URL(url).origin, "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(20_000),
      });
      return { status: res.status, location: res.headers.get("location") ?? "" };
    },
  };
}

/** Which request is posting a job, and whether its POST was already tried. */
interface Attempt { jobId: string; request: string; posting: boolean }

export async function send(ctx: StepContext, http: Http, nowMs: number): Promise<StepResult> {
  const cfg = ctx.config as Config;
  const req = ctx.input as unknown as SendRequest;
  const origin = (cfg.origin ?? "https://getapro.lv").replace(/\/$/, "");
  const jobId = String(req.jobId ?? "");
  const attemptsFile = join(ctx.paths.cellOut, "attempts.json");
  const attempts = readJson<Attempt[]>(attemptsFile, []);
  const mine = attempts.find((a) => a.jobId === jobId && ctx.messageKey !== undefined && a.request === ctx.messageKey);
  const request = ctx.messageKey;
  const remember = (posting: boolean): void => {
    if (request !== undefined) writeJsonAtomic(attemptsFile, [{ jobId, request, posting }, ...attempts.filter((a) => a.jobId !== jobId)].slice(0, 200));
  };
  const base = { jobId, title: String(req.title ?? ""), url: String(req.url ?? `${origin}/job/details/${jobId}`), cost: Number(req.cost), ...(req.costTo !== undefined ? { costTo: Number(req.costTo) } : {}) };
  const answer = (fields: Record<string, unknown>): StepResult => ({
    output: { emit: [{ type: "task.leads.bid_sent", idempotency_key: `bid:${jobId}:${request ?? nowMs}`, payload: { ...base, ...fields } }], ...base, ...fields },
  });

  if (!/^\d+$/.test(jobId)) return answer({ ok: false, why: `«${jobId}» is not a GetaPro job id` });
  if (!Number.isInteger(base.cost) || base.cost < 1 || base.cost > 99999) return answer({ ok: false, why: `price ${req.cost} is not a whole number of euros between 1 and 99999` });
  if (base.costTo !== undefined && (!Number.isInteger(base.costTo) || base.costTo < base.cost || base.costTo > 99999)) {
    return answer({ ok: false, why: `range ${base.cost}–${req.costTo} is not whole euros, low to high, at most 99999` });
  }
  const message = String(req.message ?? "").trim();
  const max = cfg.maxMessageChars ?? 2000;
  if (!message) return answer({ ok: false, why: "the letter is empty" });
  if (message.length > max) return answer({ ok: false, why: `the letter is ${message.length} characters, GetaPro takes ${max}` });

  const seenFile = join(ctx.paths.cellOut, "sent.json");
  const sent = readJson<string[]>(seenFile, []);
  if (sent.includes(jobId) && !mine) return answer({ ok: false, why: "this machine already sent a bid on this job" });
  if (!mine) remember(false);

  const viewUrl = `${origin}/job/getdetailsactionview/${jobId}`;
  const recordSent = (): void => { if (!sent.includes(jobId)) writeJsonAtomic(seenFile, [jobId, ...sent].slice(0, 2000)); };
  /** GetaPro's own number for the bid. Nice to know, never a reason to call a placed bid a failed one. */
  const placeOf = async (): Promise<{ position?: number; total?: number }> => {
    try {
      const after = readView((await http.get(viewUrl)).text);
      return after.kind === "placed" ? { position: after.position, total: after.total } : {};
    } catch {
      return {};
    }
  };
  /** The bid stands on the site. The same request run again tells the same, and its receipt is the same file. */
  const placed = (place: { position?: number; total?: number }): StepResult => ({ ...answer({ ok: true, ...place }), evidence: [seenFile], did: { what: "bid", to: base.url, content: { cost: base.cost, ...(base.costTo !== undefined ? { costTo: base.costTo } : {}), message } } });
  if (sent.includes(jobId)) return placed(await placeOf());

  const before = await http.get(viewUrl);
  if (before.status !== 200) return answer({ ok: false, why: `GetaPro answered HTTP ${before.status} for the job` });
  const view = readView(before.text);
  if (view.kind === "placed" && mine?.posting) {
    recordSent();
    return placed({ position: view.position, total: view.total });
  }
  if (view.kind === "placed") return answer({ ok: false, why: `a bid is already there (number ${view.position} of ${view.total})`, position: view.position, total: view.total });
  if (view.kind === "logged-out") return answer({ ok: false, why: "the GetaPro session cookie is dead — log in again and replace GETAPRO_COOKIE", sessionDead: true });
  if (view.kind === "unknown") return answer({ ok: false, why: `the bid view has neither a form nor a placed bid (${view.bytes} bytes) — the job is closed or the layout changed` });

  const referer = `${origin}/job/details/${jobId}`;
  remember(true);
  const posted = await http.post(`${origin}/bid/create`, formOf(jobId, view.token, base.cost, message, tomorrow(nowMs, cfg.timeZone ?? cfg.timezone), base.costTo), referer);
  if (posted.status !== 302 || !/posted=True/i.test(posted.location)) {
    return answer({ ok: false, why: `GetaPro did not take the bid: HTTP ${posted.status}${posted.location ? ` → ${posted.location}` : ""}` });
  }
  recordSent();
  return placed(await placeOf());
}

export default async function sendStep(ctx: StepContext): Promise<StepResult> {
  const cookie = process.env.GETAPRO_COOKIE ?? "";
  if (!cookie) return { needsHuman: "GETAPRO_COOKIE is not set on this machine — a person must put the tradesman's session in .env" };
  const ua = (ctx.config as Config).userAgent ?? "Mozilla/5.0";
  return send(ctx, httpWith(cookie, ua), Date.now());
}
