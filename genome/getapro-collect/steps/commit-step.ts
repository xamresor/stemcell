// step "commit" — the single writer: remember the jobs, and hand them to the rails in the shape they know.
//
// The shape is sslv-it-collect's `Collected` on purpose (source · fresh[] · counts · readAtIso): lead-triage
// reads `fullText || body`, `title`, `url`, `id`, `source` and asks nothing more. A second collector that
// invented a second shape would be a second triage.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readSeen } from "./pick-step.js";
import type { EnrichOut } from "./enrich-step.js";
import type { CollectConfig } from "./fetch-step.js";

export interface GetaproListing {
  id: string;
  source: "getapro";
  url: string;
  title: string;
  /** the card's clipped snippet */
  body: string;
  /** the job page's description, when it could be read */
  fullText?: string;
  bodyKind: "text" | "metadata-only";
  publishedIso: string;
  company: string;
  schedule: string;
  category: string;
  city: string;
  startDate: string;
  subtype: string;
  /** the customer's budget as the card prints it («Līdz 70,00€»), or "" */
  price: string;
  views?: number;
}

export interface Collected {
  source: "getapro";
  fresh: GetaproListing[];
  counts: { read: number; fresh: number; alreadySeen: number; enriched: number; pagesFailed: number };
  pagesFailed: { id: string; why: string }[];
  timing: { pageMs: number };
  readAtIso: string;
}

export default async function commitStep(ctx: StepContext): Promise<StepResult> {
  const e = ctx.state["enrich"] as EnrichOut | undefined;
  if (!e) return { output: null, needsHuman: "the enrich step produced nothing — nothing to commit" };
  const fresh: GetaproListing[] = e.fresh.map((c) => {
    const p = e.pages[c.id];
    return {
      id: c.id,
      source: "getapro",
      url: c.url,
      title: p?.title || c.title,
      body: c.snippet,
      ...(p ? { fullText: p.text } : {}),
      bodyKind: p ? "text" : "metadata-only",
      publishedIso: c.publishedIso,
      company: "",
      schedule: p?.startDate ? `Uzsākt: ${p.startDate}` : "",
      category: p?.service || c.service,
      city: p?.city || c.city,
      startDate: p?.startDate ?? "",
      subtype: p?.subtype ?? "",
      price: c.price,
      ...(p?.views !== undefined ? { views: p.views } : {}),
    };
  });
  const keep = (ctx.config as CollectConfig).seenKeep ?? 4000;
  mkdirSync(dirname(e.seenFile), { recursive: true });
  writeFileSync(e.seenFile, JSON.stringify([...fresh.map((l) => l.id), ...readSeen(e.seenFile)].slice(0, keep)));
  const out: Collected = {
    source: "getapro",
    fresh,
    counts: { read: e.read, fresh: fresh.length, alreadySeen: e.alreadySeen, enriched: Object.keys(e.pages).length, pagesFailed: e.pagesFailed.length },
    pagesFailed: e.pagesFailed,
    timing: { pageMs: e.pageMs },
    readAtIso: e.readAtIso,
  };
  return { output: out, evidence: [e.seenFile] };
}
