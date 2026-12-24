// The Telegram Bot API surface this organ uses: long-poll getUpdates, sendMessage, and the buttons under a message.
// TELEGRAM_API_BASE overrides the host (tests point it at a local mock server).
interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
}

/** Somebody pressed a button. The message it hangs under may be gone by then, and so may its text. */
export interface TgPress {
  id: string;
  data?: string;
  from: TgUser;
  message?: { message_id: number; chat: { id: number }; reply_markup?: { inline_keyboard?: { text: string; callback_data?: string }[][] } };
}

export interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    chat: { id: number; type: string; title?: string; username?: string };
    from?: TgUser;
    /** what it answers */
    reply_to_message?: { text?: string };
  };
  callback_query?: TgPress;
}

/** `code` comes back when somebody presses it. What it means only the one who asked knows. */
export interface TgButton {
  text: string;
  code: string;
}

export interface TgApi {
  /** the bot itself: the owner has to find it by its name */
  me(): Promise<TgUser>;
  getUpdates(offset: number, timeoutS: number, stop?: AbortSignal): Promise<TgUpdate[]>;
  /** `asks`: the person's next message is an answer to this one, and their Telegram opens the field for it */
  sendMessage(chatId: number, text: string, under?: { buttons: TgButton[] } | { asks: true }): Promise<void>;
  /** The button stops turning, and in the place of all buttons stands the one that was pressed. */
  settle(press: TgPress, chosen: string): Promise<void>;
}

/** The API refuses a longer message whole, so a long reply would never arrive at all. */
export const MAX_MESSAGE_CHARS = 4096;
/** and a longer code */
export const MAX_CODE_BYTES = 64;
/** The code of a button that says what was chosen, and does nothing. */
export const SETTLED = "·";

/** Cut a text into parts the API accepts: at line breaks where possible, by force inside one endless line. */
export function splitMessage(text: string, max = MAX_MESSAGE_CHARS): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const lineBreak = rest.lastIndexOf("\n", max);
    if (lineBreak > 0) {
      parts.push(rest.slice(0, lineBreak));
      rest = rest.slice(lineBreak + 1);
      continue;
    }
    // an emoji is two UTF-16 units; a cut between them breaks the character on both sides
    const splitsPair = /[\uD800-\uDBFF]/.test(rest.charAt(max - 1));
    const cut = splitsPair ? max - 1 : max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts.filter((p) => p.trim() !== "");
}

/** Short words stand beside each other, longer ones each on a line of their own: a phone is narrow. */
const rows = (buttons: { text: string; callback_data: string }[]) => (buttons.every((b) => b.text.length <= 14) && buttons.length <= 3 ? [buttons] : buttons.map((b) => [b]));

export function tgApi(token: string): TgApi {
  const base = `${process.env.TELEGRAM_API_BASE ?? "https://api.telegram.org"}/bot${token}`;
  async function call<T>(method: string, params: Record<string, unknown>, timeoutMs = 15_000, stop?: AbortSignal): Promise<T> {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(stop ? [stop] : [])]),
    });
    const body = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !body.ok) throw new Error(`telegram ${method}: ${body.description ?? res.status}`);
    return body.result as T;
  }
  return {
    me: () => call<TgUser>("getMe", {}),
    getUpdates: (offset, timeoutS, stop) =>
      call<TgUpdate[]>("getUpdates", { offset, timeout: timeoutS, allowed_updates: ["message", "callback_query"] }, (timeoutS + 10) * 1000, stop),
    sendMessage: async (chatId, text, under) => {
      const markup = !under ? undefined : "buttons" in under ? { inline_keyboard: rows(under.buttons.map((b) => ({ text: b.text, callback_data: b.code }))) } : { force_reply: true };
      await call("sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...(markup ? { reply_markup: markup } : {}) });
    },
    settle: async (press, chosen) => {
      await call("answerCallbackQuery", { callback_query_id: press.id });
      if (!press.message) return;
      const markup = { inline_keyboard: [[{ text: `✓ ${chosen}`, callback_data: SETTLED }]] };
      await call("editMessageReplyMarkup", { chat_id: press.message.chat.id, message_id: press.message.message_id, reply_markup: markup });
    },
  };
}
