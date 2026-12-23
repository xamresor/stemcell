// The receipt of an outside action: what left, to whom, how far its content could be trusted, who allowed it, which
// runs led to it, and what all that cost.
//
// WHY (2026-12-23). The journal knew each of these, in lines that nobody would put together by hand, and it holds no
// content on purpose. But "why did my customer get this letter?" is asked about one letter. So the answer lies in one
// file, <instance>/out/receipts/<date>-<id>.json, written the moment the thing has been done.
//
//   · A step says what it did (`did` in its result), because nobody else knows. A step that declares an outside action
//     (`once`) and says nothing gets a receipt that says so.
//   · Who allowed it is a claim that travels with the message (`approved` in its payload). The receipt names the run
//     that it points at, and says when there is no such run in the same story.
//   · The content is in it: a receipt without the words of the letter would answer nothing. Whoever must not keep them
//     deletes the file. The journal and telemetry still have none of it.
//
// It is a plain file and it is not signed: a process that may write to out/ can write one.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { saveJson, type JournalPort } from "@stem-cell/medium";
import { runLines, type RunLine } from "./run-line.js";
import { hideSecrets } from "./secrets.js";
import { addSpend, spendFields, type Spend, type TotalSpend } from "./spend.js";
import type { StepContext } from "./steps.js";
import type { TrustLabel } from "./trust.js";

/** What a step has done outside, in its own words. */
export interface Deed {
  /** "mail", "telegram message", "github/add_issue_comment" */
  what: string;
  /** how many, when one deed is several things of a kind: "letters moved to trash", 12 */
  n?: number;
  to: string;
  /** the words that left, or whatever the service was given */
  content?: unknown;
}

/** Why this action was allowed, as it travels in the message or in what an earlier step of the run gave. */
interface Claim {
  /** a person's word for this very action */
  by?: unknown;
  at?: unknown;
  /** the run in which the person was heard */
  run?: unknown;
  /** nobody was asked, and this is the rule that allowed it */
  rule?: unknown;
}

/** What the run that heard the person must have announced. Naming some other run of the story confirms nothing. */
const DECIDED = "task.human.decided";

export interface StoryLine {
  cell: string;
  run: string;
  type: string;
  at: string;
  outcome: RunLine["outcome"];
  spend: Spend;
}

export interface ActionReceipt {
  id: string;
  at: string;
  cell: string;
  step: string;
  run: string;
  deed: Deed;
  /** the label of the run that did it: low = its content came from outside, or from a worker that does not vouch for it */
  trust?: TrustLabel;
  approved?: { by: string; at?: string; cell?: string; run?: string; note?: string } | { rule: string };
  /** the runs that led here, oldest first, this one last */
  story: StoryLine[];
  cost: TotalSpend;
}

export const receiptsDir = (instanceRoot: string): string => join(instanceRoot, "out", "receipts");

type Here = Pick<StepContext, "runId" | "messageKey" | "cell" | "type" | "trace" | "source" | "cause" | "input" | "state" | "trust">;

const clean = (v: unknown): unknown => {
  if (typeof v === "string") return hideSecrets(v);
  if (Array.isArray(v)) return v.map(clean);
  return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;
};

/** The runs that led to this one. An answer comes from another story, so from there it goes on where the question was asked. */
function leadingTo(here: Here, lines: RunLine[]): RunLine[] {
  const chain: RunLine[] = [];
  let at: Pick<RunLine, "cell" | "trace"> & { source?: string; cause?: string } = { cell: here.cell, trace: here.trace ?? "", ...(here.source ? { source: here.source } : {}), ...(here.cause ? { cause: here.cause } : {}) };
  let left = lines.length;
  const lastBefore = (fits: (r: RunLine) => boolean): RunLine | undefined => {
    while (left > 0) if (fits(lines[--left]!)) return lines[left];
    return undefined;
  };
  while (at.cause !== undefined) {
    const { cell, trace, source, cause } = at;
    const sender = lastBefore((r) => r.runId === cause && r.cell === source);
    if (!sender) break;
    chain.unshift(sender);
    at = sender;
    if (sender.trace === trace) continue;
    const asked = lastBefore((r) => r.cell === cell && r.trace === trace);
    if (!asked) break;
    chain.unshift(asked);
    at = asked;
  }
  return chain;
}

/** What an earlier step of this run says goes before what the message says: the step is this worker's own. */
function allowedBy(ctx: Here, led: RunLine[]): ActionReceipt["approved"] {
  const claim = [...Object.values(ctx.state), ctx.input].map((v) => (v as { approved?: Claim } | null | undefined)?.approved).find((a) => a?.by !== undefined || a?.rule !== undefined);
  if (claim?.by === undefined) return claim && { rule: hideSecrets(String(claim.rule)) };
  const heard = led.find((r) => r.runId === claim.run && r.emitted.includes(DECIDED));
  return {
    by: String(claim.by),
    ...(claim.at === undefined ? {} : { at: String(claim.at) }),
    ...(heard ? { cell: heard.cell, run: heard.runId } : { note: "the message says so, and no run of this story confirms it" }),
  };
}

/** Writes them, and is safe to call again: the same action of the same message is the same file. */
export function writeReceipts(o: { instanceRoot: string; journal: JournalPort; now: number; ctx: Here; step: string; deeds: Deed[]; spent: Spend }): string[] {
  const { ctx, step, deeds } = o;
  if (!deeds.length) return [];
  const dir = receiptsDir(o.instanceRoot);
  const lines = runLines(o.journal);
  const led = leadingTo(ctx, lines);
  const approved = allowedBy(ctx, led);
  const own = spendFields(o.spent);
  return deeds.map((deed, i) => {
    const id = createHash("sha256").update([ctx.cell, step, ctx.messageKey ?? ctx.runId, i].join("\n")).digest("hex").slice(0, 10);
    const there = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(`-${id}.json`)) : undefined;
    if (there) return join(dir, there);
    const at = new Date(o.now).toISOString();
    const receipt: ActionReceipt = {
      id,
      at,
      cell: ctx.cell,
      step,
      run: ctx.runId,
      deed: clean(deed) as Deed,
      ...(ctx.trust ? { trust: ctx.trust } : {}),
      ...(approved ? { approved } : {}),
      story: [
        ...led.map((r) => ({ cell: r.cell, run: r.runId, type: r.type, at: r.ts, outcome: r.outcome, spend: r.spend })),
        { cell: ctx.cell, run: ctx.runId, type: ctx.type, at, outcome: "ok" as const, spend: own },
      ],
      cost: [...led.map((r) => r.spend), own].reduce<TotalSpend>((sum, s) => addSpend(sum, s), { costUsd: 0 }),
    };
    const file = join(dir, `${at.slice(0, 10)}-${id}.json`);
    saveJson(file, receipt);
    return file;
  });
}

/** Newest first. A file that cannot be read is left out: it is somebody's edit, and the others are still true. */
export function readReceipts(instanceRoot: string, o: { max?: number; id?: string; since?: string } = {}): ActionReceipt[] {
  const dir = receiptsDir(instanceRoot);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json") && (o.id === undefined || f.endsWith(`-${o.id}.json`)) && (o.since === undefined || f.slice(0, 10) >= o.since.slice(0, 10)));
  const all = files.flatMap((f) => {
    try {
      return [JSON.parse(readFileSync(join(dir, f), "utf8")) as ActionReceipt];
    } catch {
      return [];
    }
  });
  return all.filter((r) => o.since === undefined || r.at >= o.since).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, o.max);
}
