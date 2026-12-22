// step "bridge" — the only place in the organism that speaks Telegram.
//
// One step, two directions, because a bridge is one workflow: which direction this run is going is the
// envelope's type, handed over by layer 2. The alternative was two cells sharing a token and a rate
// limit, which is two cells that must agree about a third thing.
//
// Incoming is a long poll: one batch of updates becomes one envelope each, and a message with no
// actionable text (a sticker, someone joining) hands the run to a person rather than guessing.
//
// WHOSE MESSAGES COUNT. Anybody can find a bot and write to it, and what leaves here is treated as the
// owner's word further down. So only chats named in `allowedChats` pass. The rest are dropped and counted;
// with the list empty nobody passes, and a person is told which chat wrote and which key to set.
//
// Outgoing is this cell's one external effect — `external.send`, declared and granted, and the reason
// everything else in the organism talks envelopes instead of chat.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readJson, writeJsonAtomic } from "./json-file.js";
import { splitMessage, tgApi, type TgApi, type TgUpdate } from "./telegram.js";

export interface BridgeState {
  /** the update_id to ask from next — Telegram's own cursor, kept in the cell's out/ */
  offset: number;
}

/**
 * What an inbound Telegram message becomes on the wire. Named rather than `Record<string, unknown>`,
 * because with an index-signature type on one side of the union `"skip" in p` narrows to nothing useful
 * and `p.skip` is `unknown` — which is how a skip reason nearly reached the journal as an unknown value.
 */
export interface TgNormalized {
  update_id: number;
  chat_id: number;
  message_id: number;
  text: string;
  from: string;
  ts: number;
}

/** One update → the payload the organism speaks. Pure, and the reason a mock batch is a real test. */
export function normalize(u: TgUpdate): TgNormalized | { skip: string } {
  const m = u.message;
  if (!m || !m.text || !m.text.trim()) return { skip: `update ${u.update_id}: no actionable text` };
  return {
    update_id: u.update_id,
    chat_id: m.chat.id,
    message_id: m.message_id,
    text: m.text.trim(),
    from: m.from?.username ?? m.from?.first_name ?? "unknown",
    ts: m.date,
  };
}

interface Config {
  pollSeconds?: number;
  maxPerBatch?: number;
  allowedChats?: number[];
}

/** The API is injectable so the suite can run the real protocol against a mock server, with no token. */
export async function bridge(ctx: StepContext, api: TgApi, state: { offset: number }): Promise<StepResult> {
  const cfg = ctx.config as Config;

  // ── outgoing: a reply somebody asked for ───────────────────────────────────
  if (ctx.type === "task.comms.telegram_reply_requested") {
    const chatId = Number(ctx.input.chat_id);
    const text = String(ctx.input.text ?? "").trim();
    if (!Number.isFinite(chatId) || !text) return { needsHuman: "a reply needs a chat and something to say" };
    // If a later part fails the whole reply is retried: a part read twice is better than a part never sent.
    const parts = splitMessage(text);
    for (const part of parts) await api.sendMessage(chatId, part);
    // An explicit empty emission: the message left the organism and there is nothing downstream to
    // tell. Saying nothing at all would let layer 2 apply the default for a cell with one produced
    // type — and publish this send-receipt as an inbound chat message.
    return { output: { emit: [], sent: { chat_id: chatId, chars: text.length, parts: parts.length } } };
  }

  // ── incoming: one long poll ────────────────────────────────────────────────
  const updates = await api.getUpdates(state.offset, cfg.pollSeconds ?? 25);
  const batch = updates.slice(0, cfg.maxPerBatch ?? 20);
  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [];
  const skipped: string[] = [];
  const allowed = new Set((cfg.allowedChats ?? []).map(Number));
  const strangers = new Set<number>();
  for (const u of batch) {
    const chatId = u.message?.chat.id;
    if (chatId !== undefined && !allowed.has(chatId)) {
      strangers.add(chatId);
      continue;
    }
    const p = normalize(u);
    if ("skip" in p) {
      skipped.push(p.skip);
      continue;
    }
    emit.push({
      type: "task.comms.telegram_message",
      payload: { ...p },
      // Telegram's own update_id is the identity of the message. Two polls that overlap deliver the
      // same update twice, and the wire refuses the second one — which is why the cursor below being
      // slightly stale is harmless.
      idempotency_key: `tg:${u.update_id}`,
    });
  }
  // the cursor moves past everything we were given, including what we skipped: a sticker asked about
  // twice is a sticker asked about forever
  if (batch.length) state.offset = Math.max(...batch.map((u) => u.update_id)) + 1;
  const output = { emit, received: emit.length, skipped, strangers: [...strangers] };
  if (allowed.size === 0 && strangers.size > 0) {
    return {
      output,
      needsHuman: `this bot obeys nobody yet: chat ${[...strangers].join(", ")} wrote to it and was not read. If that is you, add the id to \`allowedChats\` in out/config/cells/telegram-gateway.json and write again`,
    };
  }
  return { output, ...(skipped.length && !emit.length ? { needsHuman: skipped.join("; ") } : {}) };
}

export default async function step(ctx: StepContext): Promise<StepResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
  if (!token) return { needsHuman: "TELEGRAM_BOT_TOKEN is not set on this machine — a person must put it in .env" };
  const statePath = `${ctx.paths.cellOut}/cursor.json`;
  const state = readJson<BridgeState>(statePath, { offset: 0 });
  const result = await bridge(ctx, tgApi(token), state);
  writeJsonAtomic(statePath, state);
  return result;
}
