// step "conclude" — what the run announces, and the end of a letter that an outside service took: it has left only now.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { keepLetters, readLetters, type Next } from "./letter.js";

export default async function conclude(ctx: StepContext): Promise<StepResult> {
  const next = ctx.state.letter as Next;
  if (next.go) {
    const now = Date.now();
    const closedBy = ctx.messageKey ?? ctx.runId;
    keepLetters(ctx, readLetters(ctx).map((l) => (l.id === next.letter ? { ...l, state: "gone" as const, closedBy, closedAt: new Date(now).toISOString() } : l)), now);
  }
  return { output: { emit: next.emit } };
}
