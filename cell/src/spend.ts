// What a call, a step, a run or a list of runs took.
//
// WHY (2026-12-23, the idea is AgentRun's). One number stood for three facts: a price somebody named, a price nobody
// knows, and a subscription that pays. All three were shown as "$0" when they were not, and a report that says $0 is
// believed.
import type { ModelTokens } from "@stem-cell/medium";

export interface Spend {
  /** what the tools named as their price */
  costUsd?: number;
  /** taken from the budget for calls whose price nobody knows: an upper bound, not a price */
  countedUsd?: number;
  /** a subscription paid for a call: no dollars to show, and not free either */
  onPlan?: boolean;
  /** on a subscription this is the only measure of size there is */
  tokens?: ModelTokens;
}

/** A sum. Its `costUsd` is always there: "nothing was spent" is something a run can say about itself. */
export interface TotalSpend extends Spend {
  costUsd: number;
}

/** Only the keys that say something, so that a journal line without a model stays as short as it was. */
export function spendFields(s: Spend): Spend {
  return {
    ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
    ...(s.countedUsd ? { countedUsd: s.countedUsd } : {}),
    ...(s.onPlan ? { onPlan: true } : {}),
    ...(s.tokens ? { tokens: s.tokens } : {}),
  };
}

const plus = (a: number | undefined, b: number | undefined): number => (a ?? 0) + (b ?? 0);

function addTokens(a: ModelTokens | undefined, b: ModelTokens | undefined): ModelTokens | undefined {
  if (!a || !b) return a ?? b;
  const cachedInput = plus(a.cachedInput, b.cachedInput);
  return { input: a.input + b.input, output: a.output + b.output, ...(cachedInput ? { cachedInput } : {}) };
}

export function addSpend(a: TotalSpend, b: Spend): TotalSpend;
export function addSpend(a: Spend, b: Spend): Spend;
export function addSpend(a: Spend, b: Spend): Spend {
  const tokens = addTokens(a.tokens, b.tokens);
  return spendFields({
    ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: plus(a.costUsd, b.costUsd) } : {}),
    countedUsd: plus(a.countedUsd, b.countedUsd),
    onPlan: Boolean(a.onPlan || b.onPlan),
    ...(tokens ? { tokens } : {}),
  });
}

/** Cents, and more digits only where cents would say nothing. */
export function usd(n: number): string {
  if (n === 0 || n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3).replace(/0$/, "")}`;
  return `$${Number(n.toPrecision(2))}`;
}

/** The words a page or a command shows. Empty = no model was asked, so there is nothing to say about money. */
export function priceText(s: Spend): string {
  const parts = [...(s.costUsd ? [usd(s.costUsd)] : []), ...(s.countedUsd ? [`price unknown, ${usd(s.countedUsd)} counted`] : [])];
  if (parts.length) return parts.join(" + ");
  return s.onPlan ? "on plan" : s.tokens ? usd(0) : ""; // tokens and no dollars: a model on the owner's own machine
}
