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
// One gate before anyone says the word "codable", and one that nobody asks yet:
//
//   promotionReady  of its last answers beside the model so many percent were the model's as well. How many
//                   answers and how many percent is the owner's word for each worker (the goal, `learned` in
//                   the config: 95 of the last 50 unless somebody says otherwise), and insufficient evidence is
//                   never a yes — the episode law, which is why "unknown" exists as a word.
//   paybackGate     is the saving over some months worth more than the work? It was meant for a person who writes the
//                   code. A model does it for two to five dollars, and no step has been asked this so far (2026-12-24).

export interface ShadowEvidence {
  /** comparisons made in the window: a code path ran beside the ai one and the two were checked */
  judged: number;
  /** how many of them agreed */
  matched: number;
  /** how many of the others were answers that must not get lost: one is enough, and the code is not ready */
  lost?: number;
  /** runs in which the code path said it was not sure: neither for it nor against it */
  unsure?: number;
}

export interface PromotionVerdict {
  ready: boolean;
  judged: number;
  matched: number;
  reason: string;
}

/** So many percent of the last so many answers: the owner's word for the worker, and it comes with the observation. */
export interface Goal {
  goal: number;
  sample: number;
}

/** A step is promotion-ready when its sample is FULL, and as many of the comparisons agreed as the goal wants. */
export function promotionReady(shadow: ShadowEvidence | undefined, { goal, sample }: Goal): PromotionVerdict {
  const judged = shadow?.judged ?? 0;
  const matched = shadow?.matched ?? 0;
  if (judged < sample) return { ready: false, judged, matched, reason: `insufficient evidence: ${judged}/${sample} shadow runs` };
  const lost = shadow?.lost ?? 0;
  return { ready: !lost && (100 * matched) / judged >= goal - 1e-9, judged, matched, reason: `${matched}/${judged} matched, and the goal is ${goal}%${lost ? `, but ${lost} of the others must not get lost` : ""}` };
}

/** Where a step stands on its way to code, as layer 2 measured it. Codability = the share of the model's answers that its code gives. */
export interface CodeStanding {
  state?: "trying" | "on" | "off";
  version: number;
  /** in its last runs, and on the day of the last try; and of how many runs that is a share */
  now?: number;
  nowOf?: number;
  was?: number;
  wasOf?: number;
  /** that is as much as the goal asks for */
  covered?: boolean;
  tried?: string;
  /** so often the model has answered since the last try, or ever, and for so much */
  runs: number;
  usd: number;
  examples: number;
  /** so many tries in a row have brought nothing, and `givenUp`: that is as many as its owner allows */
  misses?: number;
  givenUp?: boolean;
  /** `every`: a try is due after so many answers of the model */
  goal: Goal & { every: number };
  checked: ShadowEvidence;
  back?: boolean;
}

export interface RewriteSettings {
  /** how far the codability has to move before a step that was given up is tried once more */
  rewriteAt: number;
  /** a try is due after so much money as well, if that comes before the answers */
  rewriteUsd: number;
}

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/**
 * How many times wider than its usual play a share has to move before that is no accident.
 *
 * COUNTED 2026-12-24. Ten runs against the ten before them move by twenty points almost every time, though nothing has
 * changed. With this guard, and fifty runs against fifty, a step moves by chance once in three to five thousand runs, and
 * a real fall from 45% to 10% is seen about forty runs after it began.
 */
const NO_ACCIDENT = 3;

const isMove = ({ now, nowOf, was, wasOf }: CodeStanding, by: number): boolean => {
  if (now === undefined || was === undefined || !nowOf || !wasOf) return false;
  const share = (was * wasOf + now * nowOf) / (wasOf + nowOf);
  const play = Math.sqrt(share * (1 - share) * (1 / wasOf + 1 / nowOf));
  return Math.abs(now - was) >= by - 1e-9 && Math.abs(now - was) > NO_ACCIDENT * play;
};

/**
 * Is it time to write the code of a step, or to write it anew? The reason in words, or undefined.
 *
 * The rule is the owner's (2026-12-23). After every so many answers of the model the code is written anew, with these
 * answers to learn from, and measured; until it gives everything that the model gives. When so many tries in a row have
 * brought nothing, the step was taken for more codable than it is, and nobody tries any more. Only a big move of what its
 * code gives says that the world is another one now, and that is worth one more try.
 */
export function timeToWrite(c: CodeStanding, s: RewriteSettings): string | undefined {
  if (c.state === "off") return undefined; // the owner has said no
  const { goal, every } = c.goal;
  if (c.runs < every && c.usd < s.rewriteUsd) return undefined;
  if (c.covered) return undefined;
  const paid = `for $${c.usd.toFixed(2)}`;
  if (c.tried === undefined) return `its model has answered ${c.runs} time(s) ${paid}, and nobody has written code from that yet`;
  const since = `${c.runs} answer(s) of the model ${paid} since the last try`;
  if (c.givenUp) return isMove(c, s.rewriteAt) ? `it was given up, tries without gain: ${c.misses}; its code gave ${percent(c.was!)} of the model's answers then, and gives ${percent(c.now!)} now; ${since}` : undefined;
  const gives = c.now === undefined ? "there is no code for it yet" : `its code gives ${percent(c.now)} of the model's answers`;
  return `${gives}, and the goal is ${goal}%; ${since}`;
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
