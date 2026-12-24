// Verdicts — "did this step earn the word CODABLE?", answered from the event log alone.
//
// The organism already measures two different things and they are easy to confuse:
//
//   codifiability  — output STABILITY: does this step keep producing the same answer? Necessary for
//                    crystallization, but not sufficient: a step can be perfectly stable and still
//                    have no code path that reproduces it.
//   shadow window  — REPRODUCTION: a real code path ran beside the ai one and their outputs were
//                    compared. This is the evidence that actually licenses ai → code.
//
// So the call is deliberately ordered: shadow evidence decides when it exists, stability is only a
// candidacy signal, and **absence of evidence is never a verdict** — it is `unknown`, exactly as the
// nurse's episode law demands. A cell that says "codable" without a clean shadow window is guessing,
// and this module is what makes that guess visible instead of plausible.
import type { JournalPort } from "@stem-cell/medium";
import { ENGINE_STEPS, NOT_WORKERS, measuredStability, shadowEvidence, type ShadowEvidence } from "./projections.js";
import type { Goal, Policy } from "./config.js";
import { inVain } from "./learned.js";
import type { CodeStanding } from "./lesson.js";

export type Call = "codable" | "not-codable" | "unknown" | "already-code";

/** A code path that is sure in one run of so many is still found. */
const FAR = 20;

/** What the shadow stream shows for one step, and whether that window came out clean. */
export interface PromotionVerdict {
  ready: boolean;
  /** shadow-judged runs seen in the window (matched + mismatched) */
  judged: number;
  matched: number;
  reason: string;
}

export interface StepVerdict {
  cell: string;
  step: string;
  executor: string;
  /** real (non-replayed) runs seen */
  runs: number;
  /** output stability over the window; undefined = not enough runs to say anything */
  codifiability: number | undefined;
  shadow: ShadowEvidence;
  promotion: PromotionVerdict;
  call: Call;
  /** which evidence decided, in words a human can argue with */
  why: string;
}

/**
 * Every (cell, step) the log has seen, judged — against thresholds this function is GIVEN.
 *
 * The thresholds used to be `?? 10`, `?? 3` and `?? 1` right here, which made "ten clean shadow runs
 * earn a promotion" a rule the reporting module had decided for every deployment there will ever be.
 * They are `Policy` now (`config/organism.json` → `policy.codability`, shipped defaults in
 * `DEFAULT_POLICY`), and they are REQUIRED rather than optional: an optional threshold with a default
 * is the same hard-coded number wearing a parameter's clothes. How much a code path has to show is the goal of the worker
 * whose step it is, so that is asked for each of them.
 *
 * `standingFor`: where a step stands on its way to code that this machine writes (lesson.ts). What is counted there counts
 * here, and a step that was given up is not codable, however stable it had looked.
 */
export function stepVerdicts(journal: JournalPort, policy: Policy, goalFor: (cell: string) => Goal, standingFor?: (cell: string, step: string) => CodeStanding | undefined): StepVerdict[] {
  const { window, minRuns, stableAt } = policy.codability;

  const seen = new Map<string, { cell: string; step: string; executor: string }>();
  for (const e of journal.read()) {
    if (ENGINE_STEPS.has(e.step) || NOT_WORKERS.has(e.cell)) continue; // a page being opened is not a step anybody codifies
    seen.set(`${e.cell}\0${e.step}`, { cell: e.cell, step: e.step, executor: String(e.executor) }); // how it runs now, not how it began
  }

  return [...seen.values()].map(({ cell, step, executor }) => {
    const { goal, sample } = goalFor(cell);
    const events = journal.read({ cell, step, limit: Math.max(window, sample) * FAR }).filter((e) => !e.replayed);
    const codability = measuredStability(journal, cell, step, window, minRuns);
    const code = standingFor?.(cell, step);
    const shadow = code?.checked ?? shadowEvidence(events, sample);
    // Ready = enough comparisons, and enough of them agreed. The episode law stands either way: unknown or insufficient
    // evidence never promotes.
    const enough = shadow.judged >= sample && (100 * shadow.matched) / shadow.judged >= goal - 1e-9 && !shadow.lost;
    const notSure = `${shadow.lost ? `, but ${shadow.lost} of the others must not get lost` : ""}${shadow.unsure ? `, not sure ${shadow.unsure} time(s)` : ""}`;
    const promotion: PromotionVerdict = {
      ready: enough,
      judged: shadow.judged,
      matched: shadow.matched,
      reason:
        shadow.judged < sample
          ? `insufficient evidence: ${shadow.judged}/${sample} shadow runs${notSure}`
          : shadow.matched === shadow.judged
            ? `clean window: ${shadow.matched}/${sample} matched${notSure}`
            : `${shadow.matched}/${shadow.judged} matched, and the goal is ${goal}%${notSure}`,
    };

    let call: Call;
    let why: string;
    if (executor !== "ai" && executor !== "shadow" && executor !== "replay") {
      // The question does not apply. A `code` step IS the code path; a `maintain` or `observe` step is
      // layer 2's machinery and was never a candidate for anything. Their output varying run to run is
      // usually correct — a dashboard renders fresh numbers — so calling them "not-codable" would be the
      // report inventing a problem. Stability stays visible as information.
      call = "already-code";
      const asked = shadow.unsure ? `, and asked the model in ${shadow.unsure} of ${events.length} run(s)` : "";
      why = codability === undefined ? `already crystallized${asked}` : `already crystallized${asked} (stability ${codability.toFixed(2)}, informational)`;
    } else if (code?.givenUp && !promotion.ready) {
      const gives = code.now === undefined ? "no code gives the model's answers here" : `code gives ${Math.round(code.now * 100)}% of the model's answers here, and no more`;
      call = "not-codable";
      why = `${inVain(code.misses!)}: ${gives}`;
    } else if (shadow.judged >= sample) {
      // strongest evidence available: a code path ran and was compared, as often as the goal wants it
      call = promotion.ready ? "codable" : "not-codable";
      why = promotion.reason;
    } else if (shadow.judged > 0) {
      call = "unknown";
      why = `shadow evidence started but is thin: ${shadow.matched}/${shadow.judged} matched${notSure}, need ${sample}`;
    } else if (codability === undefined) {
      call = "unknown";
      why = `insufficient evidence: ${events.length} run(s), need ${minRuns}`;
    } else if (codability >= stableAt) {
      // stable but never reproduced by code: a CANDIDATE, not a licence. Saying "codable" here is
      // the exact mistake this module exists to prevent.
      call = "unknown";
      why = `stable (${codability.toFixed(2)}) but never shadowed — candidate, not proof`;
    } else {
      call = "not-codable";
      why = `output unstable: ${codability.toFixed(2)} over ${Math.min(events.length, window)} run(s)`;
    }

    return { cell, step, executor, runs: events.length, codifiability: codability, shadow, promotion, call, why };
  });
}

const pad = (s: string, n: number): string => (s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length));

/** The same verdicts as a table a human reads without a debugger. */
export function renderVerdicts(verdicts: StepVerdict[]): string {
  const mark: Record<Call, string> = {
    codable: "✅ codable    ",
    "not-codable": "❌ not-codable",
    unknown: "❔ unknown    ",
    "already-code": "⚙️ already-code",
  };
  const lines = [
    `${pad("cell", 20)} ${pad("step", 14)} ${pad("exec", 7)} ${pad("runs", 5)} ${pad("stability", 10)} ${pad("shadow", 8)} call            why`,
    "-".repeat(120),
  ];
  for (const v of [...verdicts].sort((a, b) => (a.cell + a.step < b.cell + b.step ? -1 : 1))) {
    lines.push(
      [
        pad(v.cell, 20),
        pad(v.step, 14),
        pad(v.executor, 7),
        pad(String(v.runs), 5),
        pad(v.codifiability === undefined ? "—" : v.codifiability.toFixed(2), 10),
        pad(v.shadow.judged ? `${v.shadow.matched}/${v.shadow.judged}` : "—", 8),
        mark[v.call],
        v.why,
      ].join(" "),
    );
  }
  return lines.join("\n");
}
