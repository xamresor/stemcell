// The watcher of Telegram: what people write to the bot, and which buttons they press.
//
// One look is one long call: Telegram holds the line and answers the moment there is something. Each update becomes one
// message. Its key is Telegram's own update_id, so the same update brought twice is one message.
//
// WHOSE MESSAGES COUNT. Anybody can find a bot and write to it, and what leaves here is treated as the owner's word
// further down. So only chats named in `allowedChats` pass. The rest are dropped and counted; with the list empty nobody
// passes, and a person is told which chat wrote and which key to set.
//
// A pressed button comes back as `task.comms.answered` with the code it was given, and so does a text that a person was
// asked for (mark.ts).
import type { Look, WatchContext } from "@stem-cell/cell";
import { codeIn } from "./mark.js";
import { SETTLED, tgApi, type TgApi, type TgPress, type TgUpdate } from "./telegram.js";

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

type Said = Look["emit"][number];

/** The code of the button. It counts whether or not the screen can be brought up to date: that may be days old. */
async function pressed(api: TgApi, press: TgPress): Promise<{ code?: string; unsettled: boolean }> {
  const code = press.data ?? SETTLED;
  const label = press.message?.reply_markup?.inline_keyboard?.flat().find((b) => b.callback_data === code)?.text ?? "ok";
  const settled = await api.settle(press, code === SETTLED ? label.replace(/^✓ /, "") : label).then(() => true, () => false);
  return { ...(code === SETTLED ? {} : { code }), unsettled: !settled };
}

export default async function look(ctx: WatchContext): Promise<Look> {
  const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set on this machine — a person must put it in .env");
  const api = tgApi(token);
  const { pollSeconds = 50, maxPerBatch = 20, allowedChats = [] } = ctx.config as { pollSeconds?: number; maxPerBatch?: number; allowedChats?: number[] };
  const { offset = 0 } = ctx.state as { offset?: number };

  const batch = (await api.getUpdates(offset, pollSeconds, ctx.signal)).slice(0, maxPerBatch);
  if (!batch.length) return { emit: [], state: ctx.state };

  const allowed = new Set(allowedChats.map(Number));
  const strangers = new Set<number>();
  const emit: Said[] = [];
  const skipped: string[] = [];
  let unsettled = 0;
  for (const u of batch) {
    const press = u.callback_query;
    const chatId = press ? press.message?.chat.id : u.message?.chat.id;
    if ((press || chatId !== undefined) && !(chatId !== undefined && allowed.has(chatId))) {
      if (chatId !== undefined) strangers.add(chatId);
      continue;
    }
    const say = (type: string, payload: Said["payload"]): void => void emit.push({ type, payload, idempotency_key: `tg:${u.update_id}` });
    if (press) {
      const { code, unsettled: old } = await pressed(api, press);
      if (old) unsettled++;
      if (code) say("task.comms.answered", { code, who: nameOf(press.from), chat_id: chatId });
      continue;
    }
    const said = normalize(u);
    if ("skip" in said) {
      skipped.push(said.skip);
      continue;
    }
    const code = codeIn(u.message?.reply_to_message?.text);
    if (code) say("task.comms.answered", { code, who: said.from, chat_id: chatId, text: said.text });
    else say("task.comms.telegram_message", { ...said });
  }

  const note = [strangers.size && `${strangers.size} stranger(s) not read`, unsettled && `${unsettled} button(s) too old to be changed`].filter(Boolean).join(", ");
  const nobodyYet = allowed.size === 0 && strangers.size > 0;
  const needsHuman = nobodyYet
    ? `this bot obeys nobody yet: chat ${[...strangers].join(", ")} wrote to it and was not read. If that is you, add the id to \`allowedChats\` in out/config/cells/telegram-gateway.json and write again`
    : emit.length ? "" : skipped.join("; ");
  return {
    emit,
    // past everything that was given, also what was skipped: a sticker asked about twice is one asked about forever
    state: { offset: Math.max(...batch.map((u) => u.update_id)) + 1 },
    ...(note ? { note } : {}),
    ...(needsHuman ? { needsHuman } : {}),
  };
}
