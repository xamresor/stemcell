// step "verify" — deterministic, zero tokens, and the reason this cell is safe to run unattended.
//
// It parses the drafts, checks each one against the listing it answers, writes the survivors to disk as
// evidence, and turns each into ONE decision for a person: send it, rewrite it, or drop it. A draft that
// fails a check is not quietly fixed and not quietly published. Every listing that ends without a letter —
// refused, missing from the answer, or over the cap — goes to a person in one question; if no letter
// survives at all, the run itself stops for a human instead of announcing success.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { PickOut } from "./pick-step.js";
import { checkLetter, extractObjects } from "./claims.js";
import { offerOf, parseMarket, sumsIn, type Offer } from "./price.js";

interface Draft { id: string; subject: string; letter: string; price: unknown }

export interface LetterOut {
  drafted: { id: string; subject: string; url: string; title: string; file: string; letter: string; offer: Offer | null }[];
  rejected: { id: string; problems: string[] }[];
  counts: { asked: number; drafted: number; rejected: number; deferred: number };
  emit?: { type: string; payload: Record<string, unknown>; idempotency_key?: string }[];
}

function parseDrafts(answer: string, allowed: Set<string>): { drafts: Draft[]; problems: string[] } {
  const { objects, problems } = extractObjects(answer);
  const drafts: Draft[] = [];
  const seen = new Set<string>();
  for (const o of objects) {
    const id = String(o["id"] ?? "").trim();
    if (!allowed.has(id)) { problems.push(`a letter for a listing that was never sent: ${id || "(empty)"}`); continue; }
    if (seen.has(id)) { problems.push(`two letters for ${id} — the second is ignored`); continue; }
    seen.add(id);
    drafts.push({ id, subject: String(o["subject"] ?? "").trim(), letter: String(o["letter"] ?? "").replace(/\\n/g, "\n").trim(), price: o["price"] });
  }
  if (objects.length === 0) problems.push("the answer contained no JSON object at all");
  return { drafts, problems };
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const picked = ctx.state["pick"] as PickOut | undefined;
  if (!picked) return { output: null, needsHuman: "the pick step produced nothing — nothing to verify" };
  const cfg = ctx.config as { undercut?: number; undercutBySource?: Record<string, number>; buttons?: Record<string, string>; minChars?: number; maxChars?: number; floorEurPerHour?: number; dueHours?: number; applicant?: string; maxYears?: number };

  if (picked.sent.length === 0) {
    // Nothing was kept by triage. Not a failure, and nobody is asked anything.
    return { output: { drafted: [], rejected: [], counts: { asked: 0, drafted: 0, rejected: 0, deferred: 0 }, emit: [] } satisfies LetterOut };
  }

  const answer = ctx.state["draft"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const byId = new Map(picked.sent.map((s) => [s.id, s]));
  const { drafts, problems } = parseDrafts(text, new Set(byId.keys()));

  const rules = {
    vocabulary: picked.vocabulary,
    minChars: cfg.minChars ?? 350,
    maxChars: cfg.maxChars ?? 2000,
    floorEurPerHour: cfg.floorEurPerHour ?? 50,
    maxYears: cfg.maxYears ?? 13,
  };

  const buttons = cfg.buttons ?? {};
  const outDir = join(ctx.paths.cellOut, "letters");
  mkdirSync(outDir, { recursive: true });

  const drafted: LetterOut["drafted"] = [];
  const rejected: LetterOut["rejected"] = [];
  const evidence: string[] = [];
  const emit: NonNullable<LetterOut["emit"]> = [];

  for (const d of drafts) {
    const l = byId.get(d.id)!;
    const found = checkLetter(d, { text: l.text, title: l.title }, rules);
    // The price lives in the bid's field. A sum in the text is the old failure (2026-11-03: «150 EUR» for a
    // whole fitness-club app) and would contradict the field besides.
    const sums = sumsIn(d.letter);
    if (sums.length) found.push(`names a sum of money in the letter (${sums.join(", ")} €) — the price goes in the bid's field`);
    if (found.length) { rejected.push({ id: d.id, problems: found }); continue; }
    // A missing or broken estimate does not kill the letter: the desk then asks the owner for a price.
    const { market } = parseMarket(d.price);
    const offer = market ? offerOf(market, cfg.undercutBySource?.[l.source] ?? cfg.undercut ?? 0.1) : null;
    const priceLine = offer
      ? `цена: ${offer.kind === "range" ? `${offer.cost}–${offer.costTo}` : offer.cost} € (рынок ${offer.marketFrom}–${offer.marketTo} € минус ${Math.round(offer.undercut * 100)}%: ${offer.basis})`
      : "цена: оценки нет — назови сам";

    const file = join(outDir, `${d.id}.md`);
    writeFileSync(file, `---\nlisting: ${d.id}\nsource: ${l.source}\nurl: ${l.url}\nsubject: ${d.subject.replace(/\n/g, " ")}\ngenerated_by: lead-letter\n---\n\n${d.letter}\n`);
    evidence.push(file);
    drafted.push({ id: d.id, subject: d.subject, url: l.url, title: l.title, file, letter: d.letter, offer });

    emit.push({
      type: "task.human.decision_requested",
      // the domain's identity: one listing, one decision, however often this reruns. The field is `idempotency_key`
      // — layer 2 reads exactly that name; a `key` here was silently ignored and three letters became ONE envelope
      // (found on the server 2026-09-10: three drafts, one decision in the inbox).
      idempotency_key: `lead-letter:${d.id}`,
      payload: {
        id: `letter-${d.id}`,
        title: `Отклик на «${(l.title || l.role || d.id).slice(0, 70)}»`,
        detail: `${l.source} · ${l.url}\nпочему подошло: ${l.why}\nоплата по объявлению: ${l.pay}\n${priceLine}\n\nТема: ${d.subject}\n\n${d.letter}`,
        options: ["send", ...(buttons["rewrite"] === "" ? [] : ["rewrite"]), "drop"],
        labels: buttons,
        dueHours: cfg.dueHours ?? 48,
        askedBy: "lead-letter",
        subject: { listing: d.id, url: l.url, file },
        // the letter and its board, bare: a desk that sends it on must not parse them back out of `detail` (2026-10-28)
        source: l.source,
        letter: d.letter,
        offer,
      },
    });
  }

  const answered = new Set(drafts.map((d) => d.id));
  for (const l of picked.sent) if (!answered.has(l.id)) rejected.push({ id: l.id, problems: ["no letter came back for it"] });

  const out: LetterOut = {
    drafted,
    rejected: [...rejected, ...(problems.length ? [{ id: "(answer)", problems }] : [])],
    counts: { asked: picked.sent.length, drafted: drafted.length, rejected: rejected.length + (problems.length ? 1 : 0), deferred: picked.deferred.length },
    emit,
  };

  if (drafted.length === 0) {
    return {
      output: { ...out, emit: [] },
      needsHuman: `no draft survived the checks: ${[...rejected.map((r) => `${r.id}: ${r.problems.join("; ")}`), ...problems].slice(0, 3).join(" | ")}${picked.deferred.length ? ` — and over the cap, never tried: ${picked.deferred.map((l) => l.id).join(", ")}` : ""}`,
      ...(evidence.length ? { evidence } : {}),
    };
  }
  if (rejected.length + picked.deferred.length > 0) emit.push(askAboutUnwritten(rejected, picked));
  return { output: out, evidence };
}

/** One question about every kept listing that has no letter. Its identity is the set of ids, so a rerun asks once. */
function askAboutUnwritten(rejected: LetterOut["rejected"], picked: PickOut): NonNullable<LetterOut["emit"]>[number] {
  const listing = new Map([...picked.sent, ...picked.deferred].map((l) => [l.id, l]));
  const left = [
    ...rejected.map((r) => ({ id: r.id, why: r.problems.join("; ") })),
    ...picked.deferred.map((l) => ({ id: l.id, why: `over the cap of ${picked.sent.length} letters a run` })),
  ];
  // not `letter-…`: that prefix belongs to a real letter, and the desk and the ledger read it that way
  const id = `unwritten-${createHash("sha256").update(left.map((l) => l.id).sort().join("\n")).digest("hex").slice(0, 12)}`;
  return {
    type: "task.human.decision_requested",
    idempotency_key: id,
    payload: {
      id,
      title: `${left.length} kept listing(s) have no letter`,
      detail: [
        ...left.map((l) => `- ${listing.get(l.id)?.title || l.id} (${l.id}) ${listing.get(l.id)?.url ?? ""}\n  ${l.why}`),
        "",
        "Neither answer starts a new draft: write to the ones worth it by hand.",
      ].join("\n"),
      options: ["reviewed", "ignore"],
      askedBy: "lead-letter",
      subject: { listings: left.map((l) => l.id) },
    },
  };
}
