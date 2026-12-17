// step "enrich" — each fresh job's own page, once. Runs only when pick found something.
//
// A page that cannot be read does not drop the job: the card's snippet travels, marked metadata-only, and
// the failure is counted. Dropping a job because a page timed out loses the fastest hour of the window.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { PageUnreadable, extractJob, type JobPage } from "./page.js";
import { fixtureDirOf, readPage, sleep, type CollectConfig } from "./fetch-step.js";
import type { PickOut } from "./pick-step.js";

export interface EnrichOut extends PickOut {
  pages: Record<string, JobPage>;
  pagesFailed: { id: string; why: string }[];
  pageMs: number;
}

export default async function enrichStep(ctx: StepContext): Promise<StepResult> {
  const picked = ctx.state["pick"] as PickOut | undefined;
  if (!picked) return { output: null, needsHuman: "the pick step produced nothing — nothing to enrich" };
  const cfg = ctx.config as CollectConfig;
  const pages: Record<string, JobPage> = {};
  const pagesFailed: EnrichOut["pagesFailed"] = [];
  const t0 = Date.now();
  if (cfg.readPages !== false) {
    const max = cfg.maxPagesPerRun ?? 25;
    for (const [i, card] of picked.fresh.slice(0, max).entries()) {
      try {
        if (i > 0 && !fixtureDirOf(ctx)) await sleep(cfg.minIntervalMs ?? 1500);
        pages[card.id] = extractJob(await readPage(ctx, card.url, `job-${card.id}.html`));
      } catch (e) {
        pagesFailed.push({ id: card.id, why: e instanceof PageUnreadable ? e.message : String((e as Error).message ?? e) });
      }
    }
  }
  return { output: { ...picked, pages, pagesFailed, pageMs: Date.now() - t0 } satisfies EnrichOut };
}
