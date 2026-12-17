// The "route" step — deterministic, zero LLM, pure. It reads classify's verdict and says what should be
// emitted; layer 2 does the emitting, because a step that sends its own messages is a step that has an
// opinion about who is listening (LAYERS R3).
//
// It never blindly trusts classify. The issue key is re-validated against the same regex, and a key
// visible in the RAW TEXT rescues an extraction the model missed — the deterministic floor under a
// generative step. This is also the reason classify can be crystallized later: there is already a
// cheaper answer to compare it against.
//
// The one thing worth reading twice is the idempotency key. "The spec for PROJ-1234" is a piece of DOMAIN
// identity: two people asking on different days are asking for one spec, and only this step knows that.
// A human reply is the opposite — somebody fixed the cause and is deliberately asking again, so it
// carries a fresh identity or the wire's dedupe would swallow the restart.

const KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b/;

/** classify is an ai step, so its output is `{ text }` — model prose, possibly fenced. */
export function readVerdict(state) {
  const raw = state?.classify;
  const text = typeof raw === "string" ? raw : typeof raw?.text === "string" ? raw.text : "";
  const stripped = text.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  // A model that answered with prose around the object is common enough to handle, and cheaper to
  // handle here than to re-prompt: take the first {...} block.
  const body = stripped.startsWith("{") ? stripped : (stripped.match(/\{[\s\S]*\}/) ?? [""])[0];
  if (!body) return undefined;
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" && typeof v.intent === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

export default async function route(ctx) {
  const v = readVerdict(ctx.state);
  // Not a failure: a model that answered with something unusable is a thing a person should see once,
  // not a thing to retry sixty times an hour against the same input.
  if (!v) return { needsHuman: "classify returned no usable verdict — the reply was not a JSON object" };

  // Which inlet this arrived through, taken from the envelope rather than guessed from the payload.
  // Guessing was the first version of this port and it was wrong: a human's reply looks enough like a
  // chat message that it was routed as one, which quietly turned a deliberate restart into a duplicate
  // the wire then swallowed. That is why layer 2 hands the step its type.
  const humanReply = ctx.type === "task.human.reply";
  // A reply's text is the person's answer; a chat message carries its own text plus what it is about.
  const text = humanReply
    ? [String(ctx.input.text ?? ""), ctx.input.taskKey && ctx.input.taskKey !== "note" ? `(re: ${String(ctx.input.target ?? "")} ${String(ctx.input.taskKey)})` : ""].filter(Boolean).join(" ")
    : String(ctx.input.text ?? "");
  const chatId = Number(ctx.input.chat_id);
  // The mail inlet: no chat, but somebody to write back to. `message_id` is the mail's own identity.
  const mail = ctx.type === "task.comms.mail_message";
  const replyTo = mail ? String(ctx.input.from_email ?? ctx.input.reply_to ?? "").trim() : "";
  const source = String(ctx.input.update_id ?? ctx.input.message_id ?? ctx.runId); // ties every emission to the ONE message
  const from = String(ctx.input.from ?? ctx.input.from_name ?? replyTo ?? "owner");

  const claimedKey = (v.key ?? "").toUpperCase().match(KEY_RE)?.[1] ?? null;
  const textKey = text.toUpperCase().match(KEY_RE)?.[1] ?? null;
  const key = claimedKey ?? textKey;

  const emit = [];
  let reply;
  if (v.intent === "spec_draft" && key) {
    emit.push({
      type: "task.uat.spec_requested",
      payload: { key, summary: v.summary || text },
      // the domain's identity: one spec per issue, however many people ask — except when a human is
      // explicitly asking again, which is a restart and must not be deduped away
      idempotency_key: humanReply ? `spec-draft:${key}:${source}` : `spec-draft:${key}`,
    });
    reply = v.reply || `Принято: ${key} в очереди на спеку.`;
  } else if (v.intent === "spec_draft") {
    reply = v.reply || "Нужен ключ задачи (например PROJ-1234) — по какой таске делать спеку?";
  } else if (v.intent === "crm_record") {
    // The note travels whole: contact-intake reads it again with the deployment's own vocabulary, and the
    // classify verdict here is only the doorman's "this is about a person". Where to answer travels with it.
    emit.push({
      type: "task.crm.record_requested",
      payload: { text, from, source, ...(Number.isFinite(chatId) && chatId !== 0 ? { chat_id: chatId } : {}), ...(replyTo ? { reply_to: replyTo, subject: String(ctx.input.subject ?? "") } : {}) },
      // one message, one record — a retry of the same message is the same note, a new message is a new one
      idempotency_key: `crm-record:${source}`,
    });
    // contact-intake answers the requester itself, with what it actually recorded; a second reply from
    // here would be "noted" followed by "recorded", and the first one would be a promise.
    reply = undefined;
  } else if (v.intent === "crm_query") {
    emit.push({
      type: "task.crm.query_requested",
      payload: { text, from, source, ...(Number.isFinite(chatId) && chatId !== 0 ? { chat_id: chatId } : {}), ...(replyTo ? { reply_to: replyTo, subject: String(ctx.input.subject ?? "") } : {}) },
      idempotency_key: `crm-query:${source}`,
    });
    reply = undefined; // the tracker answers with the list
  } else {
    reply = v.reply || "Не понял задачу. Могу: сделать спеку по Jira-таске (пришли ключ, например PROJ-1234).";
  }

  // A human reply has no chat behind it: the answer lives in the run record, and asking the gateway to
  // send to chat 0 would be a message to nobody. A CRM intent has no reply from here at all — the cell
  // that does the work answers.
  if (reply !== undefined && Number.isFinite(chatId) && !mail) {
    emit.push({
      type: "task.comms.telegram_reply_requested",
      payload: { chat_id: chatId, text: reply },
      idempotency_key: `reply:tg:${source}`,
    });
  }
  if (reply !== undefined && replyTo) {
    emit.push({
      type: "task.comms.mail_send_requested",
      payload: { to: replyTo, subject: `Re: ${String(ctx.input.subject ?? "").slice(0, 80)}`, text: reply },
      idempotency_key: `reply:mail:${source}`,
    });
  }

  return { output: { emit, reply: reply ?? null, key, intent: v.intent } };
}
