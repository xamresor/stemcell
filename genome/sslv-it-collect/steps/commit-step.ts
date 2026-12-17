// step "commit" — the only step that writes, and the last one that runs.
//
// It records the ids we are ABOUT to announce, so a crash before this point costs one wasted scan and
// never a lost listing. The store is trimmed: a rail that runs for a year should not carry a megabyte of
// ids for vacancies that expired in spring.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { Listing } from "./rss.js";
import { readSeen } from "./pick-step.js";
import type { EnrichOut } from "./enrich-step.js";

export interface Collected {
  source: "ss.lv";
  fresh: Listing[];
  counts: { read: number; fresh: number; alreadySeen: number; feeds: number; unreachable: number; enriched: number; pagesFailed: number };
  perFeed: EnrichOut["perFeed"];
  unreachable: EnrichOut["unreachable"];
  pagesFailed: EnrichOut["pagesFailed"];
  timing: { pageMs: number; feedMs: number };
  readAtIso: string;
}

export default async function commitStep(ctx: StepContext): Promise<StepResult> {
  const e = ctx.state["enrich"] as EnrichOut | undefined;
  if (!e) return { output: null, needsHuman: "the enrich step produced nothing — nothing to commit" };
  const keep = (ctx.config as { seenKeep?: number }).seenKeep ?? 4000;

  mkdirSync(dirname(e.seenFile), { recursive: true });
  writeFileSync(e.seenFile, JSON.stringify([...e.fresh.map((l) => l.id), ...readSeen(e.seenFile)].slice(0, keep)));

  const out: Collected = {
    source: "ss.lv",
    fresh: e.fresh,
    counts: {
      read: e.read,
      fresh: e.fresh.length,
      alreadySeen: e.alreadySeen,
      feeds: e.perFeed.length,
      unreachable: e.unreachable.length,
      enriched: e.enriched,
      pagesFailed: e.pagesFailed.length,
    },
    perFeed: e.perFeed,
    unreachable: e.unreachable,
    pagesFailed: e.pagesFailed,
    timing: { pageMs: e.pageMs, feedMs: e.perFeed.reduce((a, f) => a + f.ms, 0) },
    readAtIso: e.readAtIso,
  };
  return { output: out, evidence: [e.seenFile] };
}
