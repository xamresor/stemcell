// step "pick" — decide what is new and open, and write NOTHING.
//
// Same order as the ss.lv rail, for the same reason: dedupe before reading pages (or every scan re-reads
// every job), commit after (or a failed page loses a job already marked as announced). A closed job
// (badge other than `Approved`) is not new work, whatever the seen-store says.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { Card } from "./listing.js";
import type { CollectConfig, FetchOut } from "./fetch-step.js";

export interface PickOut {
  fresh: Card[];
  read: number;
  alreadySeen: number;
  closed: number;
  seenFile: string;
  perCategory: FetchOut["perCategory"];
  unreachable: FetchOut["unreachable"];
  readAtIso: string;
}

export function seenFileOf(ctx: StepContext): string {
  const declared = (ctx.config as CollectConfig).seenPath ?? "seen.json";
  return isAbsolute(declared) ? declared : join(ctx.paths.cellOut, declared);
}

export function readSeen(file: string): string[] {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : [];
}

export default async function pickStep(ctx: StepContext): Promise<StepResult> {
  const fetched = ctx.state["fetch"] as FetchOut | undefined;
  if (!fetched) return { output: null, needsHuman: "the fetch step produced nothing — nothing to pick from" };
  const seenFile = seenFileOf(ctx);
  const seen = new Set(readSeen(seenFile));
  const unique = [...new Map(fetched.cards.map((c) => [c.id, c])).values()]; // one job may sit in two categories
  const open = unique.filter((c) => c.status === "Approved");
  const fresh = open.filter((c) => !seen.has(c.id));
  const out: PickOut = {
    fresh,
    read: unique.length,
    alreadySeen: open.length - fresh.length,
    closed: unique.length - open.length,
    seenFile,
    perCategory: fetched.perCategory,
    unreachable: fetched.unreachable,
    readAtIso: fetched.readAtIso,
  };
  return { output: out };
}
