// step "verify" — deterministic, zero tokens. The model's answer is a claim; this is the check.
//
// Evidence-wins applied to structured output (docs/SECURITY.md §10): the answer is validated before
// anything downstream acts on it. A missing verdict, an invented id or a one-word "why" are not rounded
// off — they are listed, and if the answer is unusable the run asks for a person instead of publishing a
// confident empty result.
import { createHash } from "node:crypto";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { BriefOut } from "./brief-step.js";
import { parseVerdicts, type Verdict } from "./verdicts.js";

export interface JudgedOut {
  /** the judgement, when something was kept, and one question about the listings that did not fit */
  emit: { type: string; payload: Record<string, unknown>; idempotency_key?: string }[];
  /** every listing that was judged this run, so a page can name a dropped one too (2026-09-09) */
  sent: { id: string; title: string; url: string; source: string }[];
  keep: (Verdict & { url: string; title: string; source: string; text: string })[];
  drop: Verdict[];
  counts: { sent: number; keep: number; drop: number; problems: number; deferred: number };
  problems: string[];
  readAtIso: string;
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const brief = ctx.state["brief"] as BriefOut | undefined;
  const answer = ctx.state["judge"];
  if (!brief) return { output: null, needsHuman: "the brief step produced nothing — there is nothing to verify against" };
  if (brief.sent.length === 0) {
    // Unreachable in practice since 2026-08-18: this step declares `when = "state.brief.sent > 0"`, so an
    // empty brief means the engine never calls it. Kept as the answer to "what if it is called anyway" —
    // a quiet, legitimate nothing, never a failure.
    return { output: { sent: [], keep: [], drop: [], counts: { sent: 0, keep: 0, drop: 0, problems: 0, deferred: brief.deferred.length }, problems: [], readAtIso: brief.readAtIso, emit: [] } satisfies JudgedOut };
  }

  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const { verdicts, problems } = parseVerdicts(text, brief.sent.map((s) => s.id));
  const byId = new Map(brief.sent.map((s) => [s.id, s]));

  const keep = verdicts
    .filter((v) => v.fit === "keep")
    .map((v) => {
      const l = byId.get(v.id)!;
      return { ...v, url: l.url, title: l.title, source: l.source, text: l.text };
    });
  const drop = verdicts.filter((v) => v.fit === "drop");

  // The judgement is kept on disk by the ENGINE — `record = "output"` in the manifest — because a run that
  // announces nothing must still leave its reasoning where a person can read it (found 2026-08-18, when
  // keeping nothing meant the verdicts vanished with an envelope that was never sent).
  const judged = {
    sent: brief.sent.map((l) => ({ id: l.id, title: l.title, url: l.url, source: l.source })),
    keep,
    drop,
    counts: { sent: brief.sent.length, keep: keep.length, drop: drop.length, problems: problems.length, deferred: brief.deferred.length },
    problems,
    readAtIso: brief.readAtIso,
  };

  // Half the answer missing is not a triage result. The threshold is stated here rather than felt.
  if (verdicts.length < Math.ceil(brief.sent.length / 2)) {
    return { output: { ...judged, emit: [] } satisfies JudgedOut, needsHuman: `the model returned ${verdicts.length} usable verdicts out of ${brief.sent.length}: ${problems.slice(0, 3).join("; ")}` };
  }

  // Nothing kept must not wake the cell that pays a model to write letters.
  const emit: JudgedOut["emit"] = keep.length > 0 ? [{ type: "task.leads.judged", payload: judged }] : [];
  // A batch that did not fit is said OUT LOUD, beside the judgement and not instead of it: a run that ends
  // in needs_human announces nothing, so a refusal here would throw away the kept listings it already paid for.
  if (brief.deferred.length > 0) emit.push(askAboutDeferred(brief));
  return { output: { ...judged, emit } satisfies JudgedOut };
}

/** One question about the listings over the cap. Its identity is the set of ids, so a rerun asks it once. */
function askAboutDeferred(brief: BriefOut): JudgedOut["emit"][number] {
  const left = brief.deferred;
  const id = `untriaged-${createHash("sha256").update(left.map((l) => l.id).sort().join("\n")).digest("hex").slice(0, 12)}`;
  return {
    type: "task.human.decision_requested",
    idempotency_key: id,
    payload: {
      id,
      title: `${left.length} listing(s) did not fit this run's cap of ${brief.sent.length} and were not judged`,
      detail: [
        "The collector will not bring them again, so this list is the only place they are:",
        ...left.map((l) => `- ${l.title || l.id} (${l.id}) ${l.url}`.trim()),
        "",
        "Neither answer restarts the triage: open the ones worth a look by hand. To stop this, raise maxListingsPerRun for this machine or scan more often.",
      ].join("\n"),
      options: ["reviewed", "ignore"],
      askedBy: "lead-triage",
      subject: { listings: left.map((l) => l.id) },
    },
  };
}
