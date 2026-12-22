// step "enrich" — read the advert's own page, but only for listings that are new AND whose feed entry
// carried no prose. On a normal scan that is a handful of requests; on a quiet hour it is none.
//
// A page that cannot be read does not lose the listing: it goes forward with the truncated title and a
// stated reason, so triage can still see it and a person can still click. What it must never do is
// pretend the advert was empty.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { Listing } from "./rss.js";
import type { PickOut } from "./pick-step.js";
import { REQUEST_TIMEOUT_MS } from "./fetch-step.js";
import { PageUnreadable, extractBody } from "./page.js";

export interface EnrichOut extends PickOut {
  enriched: number;
  pagesFailed: { id: string; why: string }[];
  pageMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default async function enrichStep(ctx: StepContext): Promise<StepResult> {
  const picked = ctx.state["pick"] as PickOut | undefined;
  if (!picked) return { output: null, needsHuman: "the pick step produced nothing — nothing to enrich" };
  const cfg = ctx.config as { fixtureDir?: string; minIntervalMs?: number; readPages?: boolean; maxPagesPerRun?: number };
  if (cfg.readPages === false) return { output: { ...picked, enriched: 0, pagesFailed: [], pageMs: 0 } satisfies EnrichOut };

  const fixtureDir = cfg.fixtureDir
    ? (isAbsolute(cfg.fixtureDir) ? cfg.fixtureDir : join(ctx.paths.cellRoot, cfg.fixtureDir))
    : "";
  const gap = cfg.minIntervalMs ?? 1500;
  const cap = cfg.maxPagesPerRun ?? 25;

  const need = picked.fresh.filter((l) => l.bodyKind === "metadata-only").slice(0, cap);
  const failed: EnrichOut["pagesFailed"] = [];
  const byId = new Map<string, Listing>(picked.fresh.map((l) => [l.id, l]));
  const t0 = Date.now();
  let done = 0;

  for (const [i, l] of need.entries()) {
    let html: string;
    try {
      if (fixtureDir) {
        const path = join(fixtureDir, `msg-${l.id}.html`);
        if (!existsSync(path)) throw new Error(`fixture missing: msg-${l.id}.html`);
        html = readFileSync(path, "utf8");
      } else {
        if (i > 0 && gap > 0) await sleep(gap);
        const res = await fetch(l.url, { headers: { "user-agent": "stem-cell/leads (+contact: the machine owner)" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        html = await res.text();
      }
      const text = extractBody(html);
      byId.set(l.id, { ...l, fullText: text, bodyKind: "text" });
      done++;
    } catch (e) {
      const why = e instanceof PageUnreadable ? e.message : String((e as Error).message ?? e);
      failed.push({ id: l.id, why });
    }
  }

  const out: EnrichOut = {
    ...picked,
    fresh: picked.fresh.map((l) => byId.get(l.id) ?? l),
    enriched: done,
    pagesFailed: failed,
    pageMs: Date.now() - t0,
  };
  return { output: out };
}
