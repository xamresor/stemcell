// step "verify" — the model's digest is a claim; this is the check, and then the file, and then the wire.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { WeekFacts } from "./collect-step.js";

export interface DigestClaim { digest: string; mentions: string[] }

export function parseDigest(answer: string): DigestClaim | undefined {
  const stripped = answer.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  const body = stripped.startsWith("{") ? stripped : (stripped.match(/\{[\s\S]*\}/) ?? [""])[0];
  if (!body) return undefined;
  try {
    const v = JSON.parse(body) as Partial<DigestClaim>;
    if (!v || typeof v.digest !== "string") return undefined;
    return { digest: v.digest.replace(/\\n/g, "\n").trim(), mentions: Array.isArray(v.mentions) ? v.mentions.map(String) : [] };
  } catch {
    return undefined;
  }
}

/** Words a digest capitalises without naming anybody: its own headings, days and months. */
const NOT_NAMES = "new this week moved needs you three things to do not covered nothing outside the cards none " +
  "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december";
const WORD = /\p{L}[\p{L}\p{N}'’-]*/gu;

/**
 * Two capitalised words in a row that the week's facts do not explain — "Megan Moritz" where no card has a Moritz.
 *
 * `mentions` is the model's own list, so a name it invents and does not list used to pass. This is a reason to
 * look and not to refuse: "New York" and "Christmas Eve" look the same, and an honest digest was already paid for. What this still
 * misses: an invented single name ("Megan called"), and a wrong pairing of two real words ("Anna Reed").
 * A word counts as known without its last two letters, because a name changes its ending in Latvian and Russian.
 */
export function strangersIn(digest: string, facts: WeekFacts): string[] {
  const known = [...new Set(`${facts.factsText} ${facts.namesText} ${facts.headline} ${facts.allowedNames.join(" ")} ${NOT_NAMES}`.toLowerCase().match(WORD) ?? [])];
  const isKnown = (word: string): boolean => {
    const w = word.toLowerCase();
    if (known.includes(w)) return true;
    const stem = w.slice(0, Math.max(3, w.length - 2));
    return w.length >= 4 && known.some((k) => k.startsWith(stem));
  };
  const found = new Set<string>();
  for (const m of digest.matchAll(/\p{Lu}[\p{L}'’-]+(?=[ \u00a0](\p{Lu}[\p{L}'’-]+))/gu)) {
    const [first, second] = [m[0], m[1]!];
    // the first word of a sentence has a capital whatever it is: "Send Anna", "Write Tom"
    const opens = /(?:^|[.!?:;•\n—–-]|\d\))\s*["“«(]*$/u.test(digest.slice(0, m.index));
    if (isKnown(second) && (opens || isKnown(first))) continue;
    found.add(`${first} ${second}`);
  }
  return [...found];
}

/** Pure: every way the digest can be wrong, named. */
export function inspectDigest(d: DigestClaim, facts: WeekFacts, minChars: number): string[] {
  const problems: string[] = [];
  if (d.digest.length < minChars) problems.push(`the digest is too short to be a digest (${d.digest.length} chars)`);
  if (/\{\{[^}]+\}\}/.test(d.digest)) problems.push("an unfilled template placeholder survived");
  if (/\b(TODO|TBD|lorem ipsum)\b/i.test(d.digest)) problems.push("a stub survived into the digest");
  // the headline numbers, as digits, must be present — a digest that says "several" where the cards say 3
  // is a digest that will be argued with
  for (const [label, n] of [["new people", facts.counts.newPeople], ["overdue", facts.counts.overdue], ["quiet", facts.counts.quiet]] as const) {
    if (!new RegExp(`\\b${n}\\b`).test(d.digest)) problems.push(`the headline figure for ${label} (${n}) is not in the digest`);
  }
  // names: every mention must be a real card, names it did not list are strangersIn, below
  const allowed = new Set(facts.allowedNames);
  for (const m of d.mentions) if (!allowed.has(m.toLowerCase())) problems.push(`names somebody not in the book: ${m}`);
  return problems;
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const facts = ctx.state["collect"] as WeekFacts | undefined;
  if (!facts) return { output: null, needsHuman: "collect produced nothing — nothing to verify against" };
  const answer = ctx.state["reflect"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const claim = parseDigest(text);
  if (!claim) return { output: null, needsHuman: "reflect returned no usable digest — the answer was not a JSON object with `digest`" };

  const cfg = ctx.config;
  const problems = inspectDigest(claim, facts, Number(cfg["minChars"] ?? 200));
  if (problems.length) return { output: { problems, digest: claim.digest }, needsHuman: `the digest is not trustworthy: ${problems.join("; ")}` };

  const strangers = strangersIn(claim.digest, facts);
  const digest = strangers.length ? `${claim.digest}\n\nNot found in your cards, check before you act on it: ${strangers.join(", ")}.` : claim.digest;

  const dir = join(ctx.paths.cellOut, "digests");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${facts.today}.md`);
  writeFileSync(file, `---\nweek: ${facts.since} → ${facts.today}\ngenerated_by: weekly-digest\n---\n\n${digest}\n`);

  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [];
  const chatId = Number(cfg["ownerChatId"] ?? 0);
  const mailTo = String(cfg["ownerEmail"] ?? "").trim();
  const place = String(cfg["place"] ?? "").trim();
  const subject = `Your week in the contact book · ${facts.since} → ${facts.today}`;
  if (place) emit.push({ type: "task.comms.send_requested", payload: { to: place, subject, text: digest }, idempotency_key: `crm-digest:${facts.today}` });
  if (!place && Number.isFinite(chatId) && chatId !== 0) emit.push({ type: "task.comms.telegram_reply_requested", payload: { chat_id: chatId, text: digest }, idempotency_key: `crm-digest:tg:${facts.today}` });
  if (!place && mailTo) emit.push({ type: "task.comms.mail_send_requested", payload: { to: mailTo, subject, text: digest }, idempotency_key: `crm-digest:mail:${facts.today}` });

  return { output: { file, chars: digest.length, counts: facts.counts, told: emit.length, strangers, digest, emit }, evidence: [file] };
}
