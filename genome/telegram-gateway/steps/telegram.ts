// The Telegram Bot API surface this organ uses — long-poll getUpdates + sendMessage.
// TELEGRAM_API_BASE overrides the host (tests point it at a local mock server).
export interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    chat: { id: number; type: string; title?: string; username?: string };
    from?: { id: number; username?: string; first_name?: string };
  };
}

export interface TgApi {
  getUpdates(offset: number, timeoutS: number): Promise<TgUpdate[]>;
  sendMessage(chatId: number, text: string): Promise<void>;
}

export function tgApi(token: string): TgApi {
  const base = `${process.env.TELEGRAM_API_BASE ?? "https://api.telegram.org"}/bot${token}`;
  async function call<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !body.ok) throw new Error(`telegram ${method}: ${body.description ?? res.status}`);
    return body.result as T;
  }
  return {
    getUpdates: (offset, timeoutS) =>
      call<TgUpdate[]>("getUpdates", { offset, timeout: timeoutS, allowed_updates: ["message"] }, (timeoutS + 10) * 1000),
    sendMessage: async (chatId, text) => {
      await call("sendMessage", { chat_id: chatId, text }, 15_000);
    },
  };
}
