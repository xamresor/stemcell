// step "pick" — decide what is new, and write NOTHING.
//
// Order matters and it was chosen after a measurement: the RSS description often carries only labels
// («Kompānija … Darba dienas … Apskatīt sludinājumu»), so the advert's text has to be read from the
// listing page. Fetching pages before dedupe would mean a request per listing per scan, forever; and
// committing the seen-store before the pages are read would mean losing the text of anything whose page
// failed. So: dedupe here without writing, read pages next, commit last.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { onlyNew, type Listing } from "./rss.js";
import type { FetchOut } from "./fetch-step.js";

export interface PickOut {
  fresh: Listing[];
  read: number;
  alreadySeen: number;
  seenFile: string;
  perFeed: FetchOut["perFeed"];
  unreachable: FetchOut["unreachable"];
  readAtIso: string;
}

export function seenFileOf(ctx: StepContext): string {
  const declared = (ctx.config as { seenPath?: string }).seenPath ?? "seen.json";
  return isAbsolute(declared) ? declared : join(ctx.paths.cellOut, declared);
}

export function readSeen(file: string): string[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : [];
}

export default async function pickStep(ctx: StepContext): Promise<StepResult> {
  const fetched = ctx.state["fetch"] as FetchOut | undefined;
  if (!fetched) return { output: null, needsHuman: "the fetch step produced nothing — nothing to pick from" };
  const seenFile = seenFileOf(ctx);
  const fresh = onlyNew(fetched.listings, new Set(readSeen(seenFile)));
  const out: PickOut = {
    fresh,
    read: fetched.listings.length,
    alreadySeen: fetched.listings.length - fresh.length,
    seenFile,
    perFeed: fetched.perFeed,
    unreachable: fetched.unreachable,
    readAtIso: fetched.readAtIso,
  };
  return { output: out };
}
