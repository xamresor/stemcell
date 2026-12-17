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
//   promotionReady  the shadow stream shows a CLEAN window. One mismatch resets it, and insufficient
//                   evidence is never a yes — the episode law, which is why "unknown" exists as a word.
//   paybackGate     crystallizing costs a person's time. Spend it only where the tokens saved over the
//                   horizon are worth more than the work.

export interface ShadowEvidence {
  /** comparisons made in the window: a code path ran beside the ai one and the two were checked */
  judged: number;
  /** how many of them agreed */
  matched: number;
}

export interface PromotionVerdict {
  ready: boolean;
  judged: number;
  matched: number;
  reason: string;
}

/**
 * A step is promotion-ready when its window of shadow comparisons is FULL and every one of them agreed.
 *
 * `window` comes from the cell's config, because how much evidence is enough is the thing being decided.
 */
export function promotionReady(shadow: ShadowEvidence | undefined, window: number): PromotionVerdict {
  const judged = shadow?.judged ?? 0;
  const matched = shadow?.matched ?? 0;
  if (judged < window) return { ready: false, judged, matched, reason: `insufficient evidence: ${judged}/${window} shadow runs` };
  if (matched < judged) return { ready: false, judged, matched, reason: `window not clean: ${judged - matched} mismatch(es)` };
  return { ready: true, judged, matched, reason: `clean window: ${matched}/${window} matched` };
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
