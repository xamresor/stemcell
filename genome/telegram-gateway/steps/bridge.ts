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
// BUTTONS (2026-12-23). Whoever asks a question gives each answer a code. A pressed button comes back as
// `task.comms.answered` with that code, and so does a text that a person was asked for: the question ends with a mark
// that holds the code, and the answer to it is a reply. This organ knows no question and no meaning of a code.
//
// Outgoing is this cell's one external effect — `external.send`, declared and granted, and the reason
// everything else in the organism talks envelopes instead of chat.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readJson, writeJsonAtomic } from "./json-file.js";
import { MAX_CODE_BYTES, SETTLED, splitMessage, tgApi, type TgApi, type TgButton, type TgUpdate } from "./telegram.js";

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

const nameOf = (u: { username?: string; first_name?: string } | undefined): string => u?.username ?? u?.first_name ?? "unknown";

/** One update → the payload the organism speaks. Pure, and the reason a mock batch is a real test. */
export function normalize(u: TgUpdate): TgNormalized | { skip: string } {
  const m = u.message;
  if (!m || !m.text || !m.text.trim()) return { skip: `update ${u.update_id}: no actionable text` };
  return {
    update_id: u.update_id,
    chat_id: m.chat.id,
    message_id: m.message_id,
    text: m.text.trim(),
    from: nameOf(m.from),
    ts: m.date,
  };
}

/** The mark at the end of a question that wants words. Telegram sends the question along with the answer to it. */
const MARK = /✎ (\S+)$/;
const marked = (text: string, code: string): string => `${text}\n\n✎ ${code}`;

interface Config {
  pollSeconds?: number;
  maxPerBatch?: number;
  allowedChats?: number[];
}

/** How long one call may hold the line. After each one it looks whether anybody waits for this process. */
const CALL_S = 5;

/** Listens until something has come, somebody else needs this process, or the time is up. */
async function listen(ctx: StepContext, api: TgApi, offset: number, seconds: number): Promise<TgUpdate[]> {
  for (let left = seconds; ; ) {
    const began = Date.now();
    const wait = Math.min(CALL_S, Math.max(0, Math.round(left)));
    const updates = await api.getUpdates(offset, wait);
    const took = (Date.now() - began) / 1000;
    left -= took;
    // a service that answers at once although it was asked to wait would be asked thousands of times
    if (updates.length || left <= 0 || took < wait / 2 || ctx.hurry?.()) return updates;
  }
}

/** The API is injectable so the suite can run the real protocol against a mock server, with no token. */
export async function bridge(ctx: StepContext, api: TgApi, state: { offset: number }): Promise<StepResult> {
  const cfg = ctx.config as Config;

  // ── outgoing: a reply somebody asked for ───────────────────────────────────
  if (ctx.type === "task.comms.telegram_reply_requested") {
    const chatId = Number(ctx.input.chat_id);
    const text = String(ctx.input.text ?? "").trim();
    if (!Number.isFinite(chatId) || !text) return { needsHuman: "a reply needs a chat and something to say" };
    const buttons = (Array.isArray(ctx.input.buttons) ? ctx.input.buttons : []) as TgButton[];
    const words = ctx.input.words_for === undefined ? undefined : String(ctx.input.words_for);
    const wrong = [...buttons.map((b) => String(b.code ?? "")), ...(words === undefined ? [] : [words])].find((c) => !c || /\s/.test(c) || Buffer.byteLength(c) > MAX_CODE_BYTES);
    if (wrong !== undefined) return { needsHuman: `a code is one word of up to ${MAX_CODE_BYTES} bytes, and ${JSON.stringify(wrong)} is not` };
    // If a later part fails the whole reply is retried: a part read twice is better than a part never sent.
    const parts = splitMessage(words === undefined ? text : marked(text, words));
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1;
      await api.sendMessage(chatId, part, !last ? undefined : buttons.length ? { buttons } : words !== undefined ? { asks: true } : undefined);
    }
    const did = ctx.input.own === true ? [] : { what: "telegram message", to: String(chatId), content: text };
    // An explicit empty emission: the message left the organism and there is nothing downstream to
    // tell. Saying nothing at all would let layer 2 apply the default for a cell with one produced
    // type — and publish this send-receipt as an inbound chat message.
    return { output: { emit: [], sent: { chat_id: chatId, chars: text.length, parts: parts.length } }, did };
  }

  // ── incoming: one long poll ────────────────────────────────────────────────
  const updates = await listen(ctx, api, state.offset, cfg.pollSeconds ?? 50);
  const batch = updates.slice(0, cfg.maxPerBatch ?? 20);
  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [];
  const skipped: string[] = [];
  const allowed = new Set((cfg.allowedChats ?? []).map(Number));
  const strangers = new Set<number>();
  let unsettled = 0;
  for (const u of batch) {
    const press = u.callback_query;
    const chatId = press ? press.message?.chat.id : u.message?.chat.id;
    if ((press || chatId !== undefined) && !(chatId !== undefined && allowed.has(chatId))) {
      if (chatId !== undefined) strangers.add(chatId);
      continue;
    }
    // Telegram's own update_id is the identity of the message. Two polls that overlap deliver the
    // same update twice, and the wire refuses the second one — which is why the cursor below being
    // slightly stale is harmless.
    const idempotency_key = `tg:${u.update_id}`;
    const answered = (code: string, who: string, more: Record<string, unknown> = {}): void =>
      void emit.push({ type: "task.comms.answered", payload: { code, who, chat_id: chatId, ...more }, idempotency_key });
    if (press) {
      const code = press.data ?? SETTLED;
      const label = press.message?.reply_markup?.inline_keyboard?.flat().find((b) => b.callback_data === code)?.text ?? "ok";
      // The press counts whether or not the screen can be brought up to date: it may be days old.
      await api.settle(press, code === SETTLED ? label.replace(/^✓ /, "") : label).catch(() => unsettled++);
      if (code !== SETTLED) answered(code, nameOf(press.from));
      continue;
    }
    const p = normalize(u);
    if ("skip" in p) {
      skipped.push(p.skip);
      continue;
    }
    const code = MARK.exec(u.message?.reply_to_message?.text ?? "")?.[1];
    if (code) answered(code, p.from, { text: p.text });
    else emit.push({ type: "task.comms.telegram_message", payload: { ...p }, idempotency_key });
  }
  // the cursor moves past everything we were given, including what we skipped: a sticker asked about
  // twice is a sticker asked about forever
  if (batch.length) state.offset = Math.max(...batch.map((u) => u.update_id)) + 1;
  const output = { emit, received: emit.length, skipped, strangers: [...strangers], ...(unsettled ? { unsettled } : {}) };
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
  const from = state.offset;
  const result = await bridge(ctx, tgApi(token), state);
  if (state.offset !== from) writeJsonAtomic(statePath, state);
  return result;
}
