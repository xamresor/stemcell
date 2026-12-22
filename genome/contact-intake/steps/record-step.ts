// step "record" — the model's claim becomes cards on disk, or a question back to the owner. Zero tokens.
//
// Four outcomes, told apart by what is on the wire afterwards:
//   the note was recorded     cards written (evidence), `task.crm.recorded`, a refresh for the board, a reply
//   the note needs one fact   nothing written, the model's ONE question goes back as the reply
//   the claim does not fit    nothing written, the reply says what was wrong, in the deployment's own words
//   the answer is no claim    nothing written, needsHuman — also when a refusal has nobody to go back to
//
// The reply goes back the way the note came: a Telegram chat gets a Telegram reply, an e-mail gets an
// e-mail. Neither is this cell's effect — the gateways declare the sending; this cell only asks.
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { BriefOut } from "./brief-step.js";
import { apply, parseClaim, type Changes } from "./cards.js";
import { activitiesPath, assignmentPath, candidaciesPath, companyPath, personPath, readStore, writeJsonAtomic } from "./store.js";

interface Emit { type: string; payload: Record<string, unknown>; idempotency_key?: string }

export interface RecordOut {
  recorded: boolean;
  created: string[];
  updated: string[];
  files: string[];
  reply: string;
  question?: string;
  emit: Emit[];
}

function replyEmits(input: Record<string, unknown>, text: string, source: string): Emit[] {
  const emits: Emit[] = [];
  const chatId = Number(input["chat_id"]);
  if (Number.isFinite(chatId) && chatId !== 0) {
    emits.push({ type: "task.comms.telegram_reply_requested", payload: { chat_id: chatId, text }, idempotency_key: `reply:tg:${source}` });
  }
  const replyTo = String(input["reply_to"] ?? "").trim();
  if (replyTo) {
    emits.push({ type: "task.comms.mail_send_requested", payload: { to: replyTo, subject: `Re: ${String(input["subject"] ?? "your note").slice(0, 80)}`, text }, idempotency_key: `reply:mail:${source}` });
  }
  return emits;
}

export default async function recordStep(ctx: StepContext): Promise<StepResult> {
  const brief = ctx.state["brief"] as BriefOut | undefined;
  if (!brief) return { output: null, needsHuman: "the brief step produced nothing — there is nothing to record against" };
  const source = String(ctx.input["source"] ?? ctx.input["update_id"] ?? ctx.runId);

  if (brief.sent === 0) {
    // An empty note is not a failure and not a question for anybody — a quiet nothing.
    return { output: { recorded: false, created: [], updated: [], files: [], reply: "", emit: [] } satisfies RecordOut };
  }

  const answer = ctx.state["interpret"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const claim = parseClaim(text);
  if (!claim) return { output: null, needsHuman: "interpret returned no usable claim — the answer was not a JSON object with `understood`" };

  const cfg = ctx.config;
  const asked = claim.question?.trim();
  if (!claim.understood || asked) {
    const reply = asked || claim.reply?.trim() || "I could not tell who or what this note is about — who was it, and what happened?";
    return { output: { recorded: false, created: [], updated: [], files: [], reply, ...(asked ? { question: asked } : {}), emit: replyEmits(ctx.input, reply, source) } satisfies RecordOut };
  }

  const store = readStore(brief.dataDir);
  const result = apply(store, claim, {
    today: brief.today,
    vocabulary: brief.vocabulary,
    retentionDays: Number(cfg["retentionDays"] ?? 1095),
    legalBasis: String(cfg["defaultLegalBasis"] ?? "legitimate_interest"),
    source: String(cfg["defaultSource"] ?? "owner_note"),
    author: brief.from,
  });
  if (!result.ok) {
    // Not rounded off and not written: the owner is told what the claim got wrong, in their own vocabulary.
    // The reply IS the hand-over to a person, so the run is ok: a run that ends in needsHuman announces
    // nothing, and the owner would wait for an answer that never left.
    const reply = `Not recorded: ${result.problems.join("; ")}`;
    const emit = replyEmits(ctx.input, reply, source);
    return {
      output: { recorded: false, created: [], updated: [], files: [], reply, emit } satisfies RecordOut,
      ...(emit.length === 0 ? { needsHuman: `the claim did not fit this deployment's vocabulary: ${result.problems.join("; ")}` } : {}),
    };
  }

  const { changes } = result;
  const files = writeChanges(brief.dataDir, result.store, changes);
  const reply = claim.reply?.trim() || `Recorded: ${[...changes.created, ...changes.updated].join(", ")}`;
  const emit: Emit[] = [
    { type: "task.crm.recorded", payload: { created: changes.created, updated: changes.updated, files, from: brief.from }, idempotency_key: `crm-recorded:${source}` },
    { type: "task.crm.refresh_due", payload: { why: "a card was just written" }, idempotency_key: `crm-refresh:${source}` },
    ...replyEmits(ctx.input, reply, source),
  ];
  return { output: { recorded: true, created: changes.created, updated: changes.updated, files, reply, emit } satisfies RecordOut, evidence: files };
}

function writeChanges(dataDir: string, store: ReturnType<typeof readStore>, changes: Changes): string[] {
  const files: string[] = [];
  for (const p of changes.people) { const f = personPath(dataDir, p.id); writeJsonAtomic(f, p); files.push(f); }
  for (const c of changes.companies) { const f = companyPath(dataDir, c.id); writeJsonAtomic(f, c); files.push(f); }
  for (const a of changes.assignments) { const f = assignmentPath(dataDir, a.id); writeJsonAtomic(f, a); files.push(f); }
  if (changes.candidacies) { const f = candidaciesPath(dataDir); writeJsonAtomic(f, store.candidacies); files.push(f); }
  if (changes.activities) { const f = activitiesPath(dataDir); writeJsonAtomic(f, store.activities); files.push(f); }
  return files;
}
