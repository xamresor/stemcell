// step "notify" — say it to the right person, and make each overdue promise somebody's decision.
//
// Who hears it is the envelope's business, not a guess from the payload:
//   task.crm.review_due             the configured owner (a place of the courier, or a chat, an e-mail, or nobody but the
//                                   run record)
//   task.crm.query_requested  whoever asked, the way they asked (chat_id or reply_to on the payload)
//
// A tick also turns every overdue follow-up into a decision for the human inbox — done / snooze / drop —
// keyed by the activity AND its due date: the same promise is asked once and not every morning, and a
// promise moved to a new date is asked again when that date passes. Nothing consumes the answer yet, so the
// question says what a person has to do, and does not promise that «snooze» comes back by itself. A question does not:
// the person asking already has the list in their hand.
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { CollectOut } from "./collect-step.js";
import { render } from "./flags.js";

interface Emit { type: string; payload: Record<string, unknown>; idempotency_key?: string }

export default async function notifyStep(ctx: StepContext): Promise<StepResult> {
  const c = ctx.state["collect"] as CollectOut | undefined;
  if (!c) return { output: null, needsHuman: "collect produced nothing — there is nothing to report" };
  const cfg = ctx.config;
  const max = Number(cfg["maxItems"] ?? 15);
  const text = render(c, max, c.today);
  const asked = ctx.type === "task.crm.query_requested";
  const source = asked ? String(ctx.input["source"] ?? ctx.runId) : `tick:${c.today}`;

  const chatId = asked ? Number(ctx.input["chat_id"]) : Number(cfg["ownerChatId"] ?? 0);
  const mailTo = asked ? String(ctx.input["reply_to"] ?? "").trim() : String(cfg["ownerEmail"] ?? "").trim();
  const place = asked ? "" : String(cfg["place"] ?? "").trim();
  const emit: Emit[] = [];
  if (place) emit.push({ type: "task.comms.send_requested", payload: { to: place, subject: `Contact book · ${c.today}`, text }, idempotency_key: `crm-tracker:${source}` });
  if (!place && Number.isFinite(chatId) && chatId !== 0) emit.push({ type: "task.comms.telegram_reply_requested", payload: { chat_id: chatId, text }, idempotency_key: `crm-tracker:tg:${source}` });
  if (!place && mailTo) emit.push({ type: "task.comms.mail_send_requested", payload: { to: mailTo, subject: asked ? `Re: ${String(ctx.input["subject"] ?? "your question").slice(0, 80)}` : `Contact book · ${c.today}`, text }, idempotency_key: `crm-tracker:mail:${source}` });

  // a tick with nobody to tell is not wrong — the run record holds the list — but the daily message only
  // goes out if there is something in it; "all clear" every morning teaches the owner to stop reading
  if (!asked && c.hasAny === 0) emit.length = 0;

  let decisions = 0;
  if (!asked) {
    for (const o of c.overdue.filter((i) => i.kind === "followup")) {
      decisions++;
      const id = `crm-followup:${o.id}:${o.date}`;
      emit.push({
        type: "task.human.decision_requested",
        idempotency_key: id,
        payload: {
          id,
          title: `Follow-up with ${o.who} is ${o.days}d overdue`,
          detail: `"${o.what}" — due ${o.date}.\n\nYour answer is kept here and does not change the card; the book changes when you write to it.\ndone — it happened; tell the book ("spoke to ${o.who}, …").\nsnooze — not now; tell the book the new date, and it is asked again when that date passes.\ndrop — the promise no longer stands.`,
          options: ["done", "snooze", "drop"],
          dueHours: Number(cfg["dueHours"] ?? 72),
          askedBy: "pipeline-tracker",
          subject: { kind: "followup", activity: o.id, who: o.who, date: o.date },
        },
      });
    }
  }

  return { output: { text, counts: c.counts, told: emit.filter((e) => e.type !== "task.human.decision_requested").length, decisions, emit } };
}
