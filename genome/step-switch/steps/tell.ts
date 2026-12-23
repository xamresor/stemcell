// The question about one step's code, or no question where the owner has said what a mistake costs.
//
// The chance of a mistake is counted as if one more had been made and two more been looked at: after ten clean runs it is
// one in twelve, and never nought. Somebody who has looked ten times does not know more than that.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { wordsFor } from "./words.js";

/** What the view `learned` says about a step (cell/src/observe.ts). */
interface Learned {
  cell: string;
  step: string;
  standing?: { version: number; runs: number; usd: number };
  source?: string;
  version?: { n: number; exam: { agreed: number; differed: number; unsure: number; failed: number }; single?: string[]; given?: string };
  shadow: { judged: number; matched: number; unsure?: number };
}

interface Settings {
  mistake?: Record<string, number>;
  language?: string;
  policy?: { codability?: { check?: number } };
}

/** How likely one more answer is wrong, for all that is known: the exam and the runs beside the model. */
export function chanceOfMistake(l: Pick<Learned, "version" | "shadow">): number {
  const exam = l.version?.exam;
  const right = l.shadow.matched + (exam?.agreed ?? 0);
  const wrong = l.shadow.judged - l.shadow.matched + (exam ? exam.differed + exam.failed : 0);
  return (wrong + 1) / (right + wrong + 2);
}

const percent = (share: number): string => `${share < 0.1 ? (share * 100).toFixed(1) : Math.round(share * 100)}%`;

export default function tell(ctx: StepContext): StepResult {
  if (ctx.state.switch) return { output: { emit: [{ type: "task.step.switched", payload: { ...(ctx.state.switch as object), by: ctx.input.decidedBy ?? ctx.cell } }] } };
  const l = ctx.state.look as Learned | undefined;
  if (!l) return { output: { emit: [] } }; // somebody's decision about something else

  const cfg = ctx.config as Settings;
  const at = `${l.cell}/${l.step}`;
  const version = l.standing?.version ?? 0;
  const subject = { learned: { cell: l.cell, step: l.step, version } };
  const chance = chanceOfMistake(l);
  const perAnswer = l.standing?.runs ? l.standing.usd / l.standing.runs : 0;
  const mistake = cfg.mistake?.[at];
  const given = l.version?.given;
  // What was written on another machine may hold a trap, and a trap does well in every ordinary run: no sum speaks for it.
  if (given === undefined && mistake !== undefined && chance * mistake < perAnswer) {
    const because = `a mistake costs $${mistake} here and comes at most once in ${Math.floor(1 / chance)} answers, and the model takes $${perAnswer.toFixed(4)} for each`;
    return { output: { emit: [{ type: "task.step.switch_due", payload: { chose: "on", subject, decidedBy: `the price of a mistake: ${because}` }, idempotency_key: `due:${at}:${version}:${ctx.messageKey ?? ctx.runId}` }] } };
  }

  const w = wordsFor(cfg.language);
  const every = Math.round(1 / (cfg.policy?.codability?.check || 0.05));
  const exam = l.version?.exam;
  const detail = [
    ...(given !== undefined ? [w.given(given.match(/.{1,4}/g)!.join("-")), ""] : []),
    w.window(l.shadow.matched, l.shadow.judged, l.shadow.unsure ?? 0),
    ...(exam ? [w.exam(exam.agreed, exam.agreed + exam.differed + exam.unsure + exam.failed)] : [w.draft]),
    w.chance(percent(chance)),
    perAnswer > 0 ? w.price(perAnswer.toFixed(4), every) : w.free(every),
    ...(l.version?.single?.length ? [w.single(l.version.single.join(", "))] : []),
    ...(l.source !== undefined ? ["", l.source] : []),
  ].join("\n");
  return {
    output: {
      emit: [
        {
          type: "task.human.decision_requested",
          payload: { id: `learned:${at}:${version}`, title: w.title(at), detail, options: ["on", "trying", "off"], labels: { on: w.on, trying: w.trying, off: w.off }, askedBy: ctx.cell, subject },
          idempotency_key: `ask:${at}:${version}`,
        },
      ],
    },
  };
}
