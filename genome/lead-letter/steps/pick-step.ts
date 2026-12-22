// step "pick" — choose which kept listings get a letter this run, and build the prompt's two halves.
//
// The applicant's facts are rendered here rather than kept in the prompt, because they are a DEPLOYMENT's
// truth about a person: another instance, another applicant, same cartridge.
import type { StepContext, StepResult } from "@stem-cell/cell";

export interface PickedListing { id: string; title: string; url: string; source: string; text: string; why: string; role: string; pay: string }
export interface PickOut {
  text: string;
  factsText: string;
  /** the deployment's own house rules for a letter — its voice, what it never mentions, how it prices */
  styleText: string;
  sent: PickedListing[];
  /** kept listings over the cap: they get no letter, so they are named for a person */
  deferred: { id: string; title: string; url: string }[];
  /** every word a letter is allowed to claim about the applicant, lowercased */
  vocabulary: string[];
}

interface JudgedIn {
  keep?: { id?: string; title?: string; url?: string; source?: string; text?: string; why?: string; role?: string; pay?: string }[];
}

export default async function pickStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { maxLettersPerRun?: number; facts?: string[]; stack?: string[]; applicant?: string; styleRules?: string[] };

  // A cartridge carries no person, so an instance that has not said WHO it writes for cannot write. This
  // is a refusal rather than a default: a letter signed by nobody, or one whose only permitted claims are
  // an empty list, is not a draft — it is a fabrication waiting for a verifier to catch it.
  const applicant = String(cfg.applicant ?? "").trim();
  const facts = cfg.facts ?? [];
  if (!applicant || facts.length === 0) {
    return {
      output: null,
      needsHuman:
        "this instance has not said who it writes for: set `applicant` and `facts` in " +
        "out/config/cells/lead-letter.json — the cartridge deliberately ships without them",
    };
  }
  const keep = ((ctx.input as JudgedIn).keep ?? []).filter((k) => String(k.id ?? "").trim());
  const max = cfg.maxLettersPerRun ?? 5;
  const sent: PickedListing[] = keep.slice(0, max).map((k) => ({
    id: String(k.id),
    title: String(k.title ?? "").trim(),
    url: String(k.url ?? ""),
    source: String(k.source ?? "unknown"),
    text: String(k.text ?? "").trim(),
    why: String(k.why ?? "").trim(),
    role: String(k.role ?? "").trim(),
    pay: String(k.pay ?? "unknown").trim(),
  }));

  const stack = cfg.stack ?? [];
  const factsText = [...facts.map((f) => `- ${f}`), `- technologies actually used: ${stack.join(", ")}`].join("\n");
  // House rules, stated by whoever owns this instance. Empty is legitimate: then only the cartridge's own
  // rules apply. What must never happen is a cartridge inventing a voice, or a person re-typing their own
  // rules into every letter and forgetting one.
  const styleText = (cfg.styleRules ?? []).map((r) => `- ${r}`).join("\n");

  const text = sent
    .map((l, i) => [
      `### ${i + 1}. id=${l.id} (${l.source})`,
      `title: ${l.title || "(none)"}`,
      l.role ? `what it is: ${l.role}` : "",
      l.pay && l.pay !== "unknown" ? `pay as stated: ${l.pay}` : "",
      l.text ? `text: ${l.text}` : "text: (none — write to the title, and say what is unclear)",
    ].filter(Boolean).join("\n"))
    .join("\n\n");

  return {
    output: {
      text: text || "(nothing to write)",
      factsText,
      styleText,
      sent,
      deferred: keep.slice(max).map((k) => ({ id: String(k.id), title: String(k.title ?? "").trim(), url: String(k.url ?? "") })),
      vocabulary: [...stack, ...facts].join(" ").toLowerCase().split(/[^a-zа-яēūīāšģķļņžčō0-9+#.]+/i).filter((w) => w.length > 1),
    } satisfies PickOut,
  };
}
