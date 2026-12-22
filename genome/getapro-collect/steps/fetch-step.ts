// step "fetch" — read every configured category listing, over the network or from a fixture directory.
//
// It reads and reports; it does not decide what is new (pick) or read job pages (enrich). A category that
// cannot be reached is a named gap; a category that answers and parses to nothing is P1-GETAPRO-PARSE-EMPTY
// and stops the run for a person — «no new jobs» is only ever said about a listing that was actually read.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { ListingUnreadable, parseListing, type Card } from "./listing.js";

export interface FetchOut {
  cards: Card[];
  unreachable: { category: string; why: string }[];
  perCategory: { category: string; cards: number; ms: number; bytes: number }[];
  readAtIso: string;
}

export interface CollectConfig {
  origin?: string;
  categories?: string[];
  fixtureDir?: string;
  userAgent?: string;
  minIntervalMs?: number;
  readPages?: boolean;
  maxPagesPerRun?: number;
  seenPath?: string;
  seenKeep?: number;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function fixtureDirOf(ctx: StepContext): string {
  const d = (ctx.config as CollectConfig).fixtureDir ?? "";
  return d ? (isAbsolute(d) ? d : join(ctx.paths.cellRoot, d)) : "";
}

export async function readPage(ctx: StepContext, url: string, fixtureFile: string): Promise<string> {
  const fixtureDir = fixtureDirOf(ctx);
  if (fixtureDir) {
    const path = join(fixtureDir, fixtureFile);
    if (!existsSync(path)) throw new Error(`fixture missing: ${fixtureFile}`);
    return readFileSync(path, "utf8");
  }
  const ua = (ctx.config as CollectConfig).userAgent ?? "stem-cell/leads (+contact: the machine owner)";
  const res = await fetch(url, { headers: { "user-agent": ua }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export default async function fetchStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as CollectConfig;
  const categories = cfg.categories ?? [];
  const readAtIso = new Date().toISOString();
  if (categories.length === 0) return { output: { cards: [], unreachable: [], perCategory: [], readAtIso } satisfies FetchOut, needsHuman: "config.categories is empty — this instance has no GetaPro categories to watch" };
  const origin = (cfg.origin ?? "https://getapro.lv").replace(/\/$/, "");
  const gap = cfg.minIntervalMs ?? 1500;

  const cards: Card[] = [];
  const unreachable: FetchOut["unreachable"] = [];
  const perCategory: FetchOut["perCategory"] = [];
  const unparseable: string[] = [];

  for (const [i, category] of categories.entries()) {
    const t0 = Date.now();
    let html: string;
    try {
      if (i > 0 && gap > 0 && !fixtureDirOf(ctx)) await sleep(gap); // one request at a time: we are a guest here
      html = await readPage(ctx, `${origin}/job/index/${category}`, `listing-${category}.html`);
    } catch (e) {
      unreachable.push({ category, why: String((e as Error).message ?? e) });
      perCategory.push({ category, cards: 0, ms: Date.now() - t0, bytes: 0 });
      continue;
    }
    try {
      const got = parseListing(category, html, origin);
      cards.push(...got);
      perCategory.push({ category, cards: got.length, ms: Date.now() - t0, bytes: html.length });
    } catch (e) {
      if (!(e instanceof ListingUnreadable)) throw e;
      unparseable.push(e.message);
      perCategory.push({ category, cards: 0, ms: Date.now() - t0, bytes: html.length });
    }
  }

  const out: FetchOut = { cards, unreachable, perCategory, readAtIso };
  if (unparseable.length > 0) return { output: out, needsHuman: `P1-GETAPRO-PARSE-EMPTY: GetaPro answered but the parser understood nothing: ${unparseable.join("; ")}` };
  if (unreachable.length === categories.length) return { output: out, needsHuman: `every GetaPro category was unreachable: ${unreachable.map((u) => `${u.category} (${u.why})`).join("; ")}` };
  return { output: out };
}
