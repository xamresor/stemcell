// Maturation — when a step has EARNED the right to stop calling the model.
//
// This lived in the engine (`cell/src/maturation.ts`) until 2026-08-02, and it did not belong there.
// "Ten clean shadow runs and the tokens saved over three months must beat the build cost" is not
// machinery — it is the nurse's opinion about when an investment pays. Layer 2 has no business holding
// an opinion about payback periods, and a deployment that wanted twenty runs and six months had to edit
// our engine to get them.
//
// So it is a gene now, and the shape of the move is the interesting part: these functions take DATA,
// not a journal. The nurse cannot reach for a port (invariant 7), so the evidence arrives inside the
// `organism` observation — `stability[].shadow` is `{judged, matched}`, measured by layer 2, judged
// here. Measuring and deciding are different jobs and they now live in different layers.
//
// Two gates, and both must pass before anyone says the word "codable":
//
//   promotionReady  the shadow stream shows a CLEAN window. One mismatch resets it, unless the owner says
//                   how much less than all is enough, and insufficient evidence is never a yes — the
//                   episode law, which is why "unknown" exists as a word.
//   paybackGate     crystallizing costs a person's time. Spend it only where the tokens saved over the
//                   horizon are worth more than the work.

export interface ShadowEvidence {
  /** comparisons made in the window: a code path ran beside the ai one and the two were checked */
  judged: number;
  /** how many of them agreed */
  matched: number;
  /** runs in which the code path said it was not sure: neither for it nor against it */
  unsure?: number;
}

export interface PromotionVerdict {
  ready: boolean;
  judged: number;
  matched: number;
  reason: string;
}

/**
 * A step is promotion-ready when its window of shadow comparisons is FULL and every one of them agreed, or
 * the share `agreeAt` of them where the owner accepts less.
 *
 * Both numbers come from the cell's config, because how much evidence is enough is the thing being decided.
 */
export function promotionReady(shadow: ShadowEvidence | undefined, window: number, agreeAt = 1): PromotionVerdict {
  const judged = shadow?.judged ?? 0;
  const matched = shadow?.matched ?? 0;
  if (judged < window) return { ready: false, judged, matched, reason: `insufficient evidence: ${judged}/${window} shadow runs` };
  if (matched === judged) return { ready: true, judged, matched, reason: `clean window: ${matched}/${window} matched` };
  if (matched / judged >= agreeAt - 1e-9) return { ready: true, judged, matched, reason: `${matched}/${judged} matched, and ${agreeAt * 100}% is enough here` };
  return { ready: false, judged, matched, reason: `window not clean: ${judged - matched} mismatch(es)` };
}

/** Where a step stands on its way to code, as layer 2 measured it. Codability = the share of the model's answers that its code gives. */
export interface CodeStanding {
  state?: "trying" | "on" | "off";
  version: number;
  was?: number;
  now?: number;
  tried?: string;
  runs: number;
  usd: number;
  examples: number;
  from?: number;
  back?: boolean;
}

export interface RewriteSettings {
  /** how far the codability has to move */
  rewriteAt: number;
  /** no sooner than after so many runs, or after so much money, whichever comes first */
  rewriteRuns: number;
  rewriteUsd: number;
  /** or this many times as many answers to write from as the last time; undefined = that is no reason */
  moreExamples?: number;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/**
 * Is it time to write the code of a step, or to write it anew? The reason in words, or undefined.
 *
 * The rule is the owner's (2026-12-23): not after so many runs, but when the codability has moved by a lot, and with
 * enough runs or money since the last time. A step that nobody has written code for yet has moved from nothing.
 */
export function timeToWrite(c: CodeStanding, s: RewriteSettings, agreeAt = 1): string | undefined {
  if (c.state === "off") return undefined; // the owner has said no
  if (c.runs < s.rewriteRuns && c.usd < s.rewriteUsd) return undefined;
  if (c.now !== undefined && c.now >= agreeAt - 1e-9) return undefined; // nothing is left to win
  const since = `${c.runs} run(s) and $${c.usd.toFixed(2)} since`;
  if (c.tried === undefined) return `its model has answered ${c.runs} time(s) for $${c.usd.toFixed(2)}, and nobody has written code from that yet`;
  if (c.was !== undefined && c.now !== undefined && Math.abs(c.now - c.was) >= s.rewriteAt - 1e-9) return `its code gives ${percent(c.now)} of the model's answers, and it was ${percent(c.was)}; ${since} the last try`;
  if (s.moreExamples !== undefined && c.examples >= Math.max(1, s.moreExamples * (c.from ?? 0))) return `${c.examples} answers are kept to write from, and at the last try it was ${c.from ?? 0}; ${since} then`;
  return undefined;
}

export interface PaybackInput {
  /** measured average AI cost of the step per run */
  aiCostPerRunUsd: number;
  /** measured run rate, per month */
  runsPerMonth: number;
  /** what building and reviewing the code path is expected to cost */
  buildCostUsd: number;
  /** months over which the saving must pay the build back */
  horizonMonths: number;
}

export interface PaybackVerdict {
  worth: boolean;
  savedUsd: number;
  ratio: number;
  reason: string;
}

/** Crystallization is an investment, not a reflex. */
export function paybackGate(input: PaybackInput): PaybackVerdict {
  const savedUsd = input.aiCostPerRunUsd * input.runsPerMonth * input.horizonMonths;
  const ratio = input.buildCostUsd > 0 ? savedUsd / input.buildCostUsd : Infinity;
  const worth = savedUsd > input.buildCostUsd;
  return {
    worth,
    savedUsd,
    ratio,
    reason: `$${savedUsd.toFixed(2)} saved over ${input.horizonMonths}mo vs $${input.buildCostUsd.toFixed(2)} build — ${worth ? "worth it" : "not yet"}`,
  };
}
