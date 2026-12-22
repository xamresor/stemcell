// step "fetch" — read every configured feed, over the network or from a fixture directory.
//
// Two things this step deliberately does NOT do: judge a listing (that is lead-triage, which pays a
// model), and decide what is new (that is the next step, which owns the seen-store). It reads, and it
// reports what it could not read.
//
// A feed that fails is NOT the end of the run: three feeds read and one unreachable is three feeds of
// real work plus a named gap. A feed that answers with something unparseable is different — that is the
// silent-zero this cell exists to catch, and it stops the run for a person.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { FeedUnreadable, parseFeed, type Listing } from "./rss.js";

export interface FetchOut {
  listings: Listing[];
  /** feeds that could not be READ (network, http status): named, never swallowed */
  unreachable: { feed: string; why: string }[];
  perFeed: { feed: string; items: number; ms: number; bytes: number }[];
  readAtIso: string;
}

/** A server that accepts the connection and never answers must cost one named gap, not the whole scan. */
export const REQUEST_TIMEOUT_MS = 20_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default async function fetchStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as {
    baseUrl?: string; feeds?: string[]; fixtureDir?: string;
    minIntervalMs?: number; maxItemsPerFeed?: number;
  };
  const feeds = cfg.feeds ?? [];
  if (feeds.length === 0) return { output: { listings: [], unreachable: [], perFeed: [], readAtIso: new Date().toISOString() } satisfies FetchOut, needsHuman: "config.feeds is empty — this instance has no ss.lv categories to watch" };

  const fixtureDir = cfg.fixtureDir
    ? (isAbsolute(cfg.fixtureDir) ? cfg.fixtureDir : join(ctx.paths.cellRoot, cfg.fixtureDir))
    : "";
  const base = (cfg.baseUrl ?? "https://www.ss.lv/lv/work/are-required").replace(/\/$/, "");
  const gap = cfg.minIntervalMs ?? 1500;

  const listings: Listing[] = [];
  const unreachable: FetchOut["unreachable"] = [];
  const perFeed: FetchOut["perFeed"] = [];
  const unparseable: string[] = [];

  for (const [i, feed] of feeds.entries()) {
    const t0 = Date.now();
    let xml: string;
    try {
      if (fixtureDir) {
        const path = join(fixtureDir, `${feed}.xml`);
        if (!existsSync(path)) throw new Error(`fixture missing: ${path}`);
        xml = readFileSync(path, "utf8");
      } else {
        if (i > 0 && gap > 0) await sleep(gap); // one request at a time, with a gap: we are a guest here
        const res = await fetch(`${base}/${feed}/rss/`, {
          headers: { "user-agent": "stem-cell/leads (+contact: the machine owner)", accept: "application/rss+xml, text/xml" },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        xml = await res.text();
      }
    } catch (e) {
      unreachable.push({ feed, why: String((e as Error).message ?? e) });
      perFeed.push({ feed, items: 0, ms: Date.now() - t0, bytes: 0 });
      continue;
    }

    try {
      const items = parseFeed(feed, xml, { max: cfg.maxItemsPerFeed ?? 40 });
      listings.push(...items);
      perFeed.push({ feed, items: items.length, ms: Date.now() - t0, bytes: xml.length });
    } catch (e) {
      if (e instanceof FeedUnreadable) {
        unparseable.push(e.message);
        perFeed.push({ feed, items: 0, ms: Date.now() - t0, bytes: xml.length });
        continue;
      }
      throw e;
    }
  }

  // P1-SSLV-PARSE-EMPTY: the feed answered, and we understood none of it. Saying "nothing new" here is
  // the lie this cell was written to make impossible.
  if (unparseable.length > 0) {
    return {
      output: { listings, unreachable, perFeed, readAtIso: new Date().toISOString() } satisfies FetchOut,
      needsHuman: `ss.lv answered but the parser understood nothing: ${unparseable.join("; ")} — the markup or the feed changed`,
    };
  }
  if (unreachable.length === feeds.length) {
    return {
      output: { listings, unreachable, perFeed, readAtIso: new Date().toISOString() } satisfies FetchOut,
      needsHuman: `every feed was unreachable: ${unreachable.map((u) => `${u.feed} (${u.why})`).join("; ")}`,
    };
  }

  return { output: { listings, unreachable, perFeed, readAtIso: new Date().toISOString() } satisfies FetchOut };
}
