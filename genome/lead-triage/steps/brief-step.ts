// step "brief" — turn the collected listings into one compact prompt body, and remember what was sent.
//
// The remembering is the load-bearing half: the verifier compares the model's answer against THIS list,
// which is how an invented listing is caught. A summary the model wrote about itself would prove nothing.
import type { StepContext, StepResult } from "@stem-cell/cell";

export interface BriefListing {
  id: string;
  source: string;
  title: string;
  url: string;
  text: string;
}
export interface BriefOut {
  text: string;
  sent: BriefListing[];
  /** listings over the cap: not judged, so named here for a person instead of being only counted */
  deferred: { id: string; title: string; url: string }[];
  /** listings dropped before the model saw them, because this machine has already answered them */
  alreadyAnswered: string[];
  readAtIso: string;
}

interface CollectedIn {
  source?: string;
  fresh?: {
    id?: string; source?: string; title?: string; url?: string; body?: string; fullText?: string;
    company?: string; schedule?: string; publishedIso?: string;
  }[];
  readAtIso?: string;
}

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}…`);

export default async function briefStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { maxListingsPerRun?: number; bodyChars?: number; alreadyAnswered?: string[] };
  const input = ctx.input as CollectedIn;
  const fresh = input.fresh ?? [];
  const max = cfg.maxListingsPerRun ?? 12;
  const bodyChars = cfg.bodyChars ?? 900;

  // What the ORGANISM cannot know and the machine can: which listings a person already answered by hand.
  // Found the expensive way (2026-08-19): a listing this instance had never announced was, in the real
  // world, an application sent two weeks earlier — and one more scan would have written to that company a
  // second time. The dedupe store answers "did we announce it"; only the deployment can answer "did we
  // already write to them".
  const answered = new Set((cfg.alreadyAnswered ?? []).map((x) => x.trim()).filter(Boolean));
  const usable = fresh.filter((l) => String(l.id ?? "").trim().length > 0);
  const alreadyAnswered = usable.filter((l) => answered.has(String(l.id))).map((l) => String(l.id));
  const waiting = usable.filter((l) => !answered.has(String(l.id)));
  const take = waiting.slice(0, max);

  const sent: BriefListing[] = take.map((l) => {
    // fullText is the advert's own page when a rail had to fetch it; body is what the feed gave.
    const text = String(l.fullText || l.body || "").trim();
    return {
      id: String(l.id),
      source: String(l.source ?? input.source ?? "unknown"),
      title: String(l.title ?? "").trim(),
      url: String(l.url ?? ""),
      text: clip(text, bodyChars),
    };
  });

  const text = sent
    .map((l, i) => {
      const parts = [
        `### ${i + 1}. id=${l.id} (${l.source})`,
        `title: ${l.title || "(none)"}`,
        l.text ? `text: ${l.text}` : "text: (the source gave none — judge on the title alone, and say if it is unclear)",
      ];
      const extra = take[i]!;
      if (extra.company) parts.push(`company: ${extra.company}`);
      if (extra.schedule) parts.push(`schedule: ${extra.schedule}`);
      return parts.join("\n");
    })
    .join("\n\n");

  return {
    output: {
      text: text || "(no listings)",
      sent,
      deferred: waiting.slice(max).map((l) => ({ id: String(l.id), title: String(l.title ?? "").trim(), url: String(l.url ?? "") })),
      alreadyAnswered,
      readAtIso: String(input.readAtIso ?? ""),
    } satisfies BriefOut,
  };
}
