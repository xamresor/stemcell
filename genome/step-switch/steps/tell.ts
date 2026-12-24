// The question about one step's code, or no question where the owner has answered it beforehand: by a goal of their own,
// or by the price of a mistake.
//
// The chance of a mistake is counted as if one more had been made and two more been looked at: after ten clean runs it is
// one in twelve, and never nought. Somebody who has looked ten times does not know more than that.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { wordsFor } from "./words.js";

/** What the view `learned` says about a step (cell/src/observe.ts). */
interface Learned {
  cell: string;
  step: string;
  standing?: { version: number; usdEach?: number };
  source?: string;
  version?: { n: number; exam: { agreed: number; differed: number; unsure: number; failed: number }; single?: string[]; given?: string };
  /** `exam`: so many of these answers are from the exam of the code, which its writer had not seen */
  shadow: { judged: number; matched: number; lost?: number; unsure?: number; since?: string; exam?: number };
  /** `own`: the owner of this machine has said it, and it is not the number that came with the engine */
  goal: { goal: number; sample: number; own?: boolean };
  /** the model would check one answer in so many, at first and later; 0 = none */
  checks: { first: number; later: number };
}

interface Settings {
  mistake?: Record<string, number>;
  language?: string;
}

/** How likely one more answer is wrong, for all that is known. The exam is among these answers for as long as it counts. */
export const chanceOfMistake = ({ judged, matched }: Learned["shadow"]): number => (judged - matched + 1) / (judged + 2);

const isReached = ({ shadow, goal }: Pick<Learned, "shadow" | "goal">): boolean => shadow.judged >= goal.sample && 100 * shadow.matched >= goal.goal * shadow.judged - 1e-9;

const percent = (share: number): string => `${share < 0.1 ? (share * 100).toFixed(1) : Math.round(share * 100)}%`;

export default function tell(ctx: StepContext): StepResult {
  if (ctx.state.switch) return { output: { emit: [{ type: "task.step.switched", payload: { ...(ctx.state.switch as object), by: ctx.input.decidedBy ?? ctx.cell } }] } };
  const l = ctx.state.look as Learned | undefined;
  if (!l) return { output: { emit: [] } }; // somebody's decision about something else

  const cfg = ctx.config as Settings;
  const at = `${l.cell}/${l.step}`;
  const version = l.standing?.version ?? 0;
  const subject = { learned: { cell: l.cell, step: l.step, version } };
  const chance = chanceOfMistake(l.shadow);
  const perAnswer = l.standing?.usdEach ?? 0;
  const mistake = cfg.mistake?.[at];
  const given = l.version?.given;
  const { goal, shadow } = l;
  // what must not get lost has no price, and no number speaks for the code that has lost it
  const cheap = mistake !== undefined && chance * mistake < perAnswer && !shadow.lost;
  const because = cheap
    ? `the price of a mistake: a mistake costs $${mistake} here and comes at most once in ${Math.floor(1 / chance)} answers, and the model takes $${perAnswer.toFixed(4)} for each`
    : mistake === undefined && goal.own && isReached(l) && !shadow.lost
      ? `the goal: ${goal.goal}% of the last ${goal.sample} answers, and the code gave ${shadow.matched} of ${shadow.judged}${shadow.exam ? `, ${shadow.exam} of them at its exam` : ""}`
      : undefined;
  // What was written on another machine may hold a trap, and a trap does well in every ordinary run: no number speaks for it.
  if (given === undefined && because !== undefined) {
    // to itself: the step that switches runs before this one, so it is a run of its own
    return { output: { emit: [{ type: "task.step.switch_due", payload: { chose: "on", subject, decidedBy: because }, idempotency_key: `due:${at}:${version}:${ctx.messageKey ?? ctx.runId}`, after_ms: 1000 }] } };
  }

  // asked once about each version, and again when it was told to go on learning, or had lost its place, and has reached the goal anew
  const about = `${at}:${version}${shadow.since !== undefined ? `:${shadow.since}` : ""}`;
  const w = wordsFor(cfg.language);
  const exam = l.version?.exam;
  const detail = [
    ...(given !== undefined ? [w.given(given.match(/.{1,4}/g)!.join("-")), ""] : []),
    w.window(shadow.matched, shadow.judged, goal.goal, shadow.lost ?? 0, shadow.exam ?? 0, shadow.unsure ?? 0),
    ...(exam ? [w.exam(exam.agreed, exam.agreed + exam.differed + exam.unsure + exam.failed)] : [w.draft]),
    w.chance(percent(chance)),
    `${perAnswer > 0 ? w.price(perAnswer.toFixed(4)) : w.nothing} ${w.checks(l.checks.first, goal.sample, l.checks.later)}`,
    ...(l.version?.single?.length ? [w.single(l.version.single.join(", "))] : []),
    ...(given === undefined && mistake === undefined ? [w.own(`stem-cell learned ${l.cell} --goal ${goal.goal}`)] : []),
    ...(l.source !== undefined ? ["", l.source] : []),
  ].join("\n");
  return {
    output: {
      emit: [
        {
          type: "task.human.decision_requested",
          payload: { id: `learned:${about}`, title: w.title(at), detail, options: ["on", "trying", "off"], labels: { on: w.on, trying: w.trying, off: w.off }, askedBy: ctx.cell, subject },
          idempotency_key: `ask:${about}`,
        },
      ],
    },
  };
}
