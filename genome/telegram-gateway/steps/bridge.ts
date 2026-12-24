// step "bridge" — the way out to Telegram, and the only place in the organism that writes there.
//
// It is this cell's one external effect: `external.send`, declared and granted, and the reason everything else in the
// organism talks envelopes instead of chat. What people write to the bot comes in through watch.ts.
//
// BUTTONS (2026-12-23). Whoever asks a question gives each answer a code, and watch.ts brings back the code of the one
// that was pressed. A question that wants words ends with a mark that holds the code. This organ knows no question and
// no meaning of a code.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { marked } from "./mark.js";
import { MAX_CODE_BYTES, splitMessage, tgApi, type TgButton } from "./telegram.js";

export default async function bridge(ctx: StepContext): Promise<StepResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN ?? "";
  if (!token) return { needsHuman: "TELEGRAM_BOT_TOKEN is not set on this machine — a person must put it in .env" };
  const api = tgApi(token);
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
