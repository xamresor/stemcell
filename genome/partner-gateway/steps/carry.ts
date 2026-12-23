// Takes a parcel to the partner's door and brings back what was said there. It travels as a message of A2A
// (a2a-protocol.org, version 1.0, HTTP with JSON), so any program that speaks A2A can stand on the other side.
//
// Whatever answers there is a stranger until its receipt is checked: its words are cut short, and it cannot send us on to
// another address.
import { MEDIA_TYPE } from "./parcel.js";

export type Said =
  /** a parcel that says "we have it"; the caller checks whose it is */
  | { receipt: string }
  /** they have it not, and will not have it when it comes again */
  | { refused: string }
  /** nobody was there, or it was too much at the moment */
  | { later: string };

const TIMEOUT_MS = 20_000;
/** A receipt has about 500 characters. */
const MAX_ANSWER = 20_000;
const TOO_MUCH_NOW = [408, 425, 429];

const shown = (text: string): string => text.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}]+/gu, " ").trim().slice(0, 300);

async function readShort(res: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    size += (part as Uint8Array).length;
    if (size > MAX_ANSWER) throw new Error("the answer is far too long for a receipt");
    parts.push(part as Uint8Array);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** `fetch failed` says nothing; its cause does. */
const reason = (e: unknown): string => {
  const { cause, message } = e as Error & { cause?: { code?: string; message?: string } };
  return shown([message, cause?.message ?? cause?.code].filter(Boolean).join(": "));
};

type Answer = { message?: { parts?: { text?: unknown; mediaType?: unknown }[] }; error?: { message?: unknown } };

export async function carry(url: string, id: string, parcel: string, timeoutMs = TIMEOUT_MS): Promise<Said> {
  let status: number;
  let text: string;
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/message:send`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/a2a+json", accept: "application/a2a+json", "a2a-version": "1.0" },
      body: JSON.stringify({ message: { messageId: id, role: "ROLE_USER", parts: [{ text: parcel, mediaType: MEDIA_TYPE }] } }),
    });
    [status, text] = [res.status, await readShort(res)];
  } catch (e) {
    return { later: reason(e) };
  }
  let said: Answer | null = null;
  try {
    said = JSON.parse(text) as Answer | null;
  } catch {
    // a page of some other program
  }
  if (status >= 500 || TOO_MUCH_NOW.includes(status)) return { later: `it answered ${status}` };
  if (status >= 400) return { refused: typeof said?.error?.message === "string" ? shown(said.error.message) : `it answered ${status}` };
  const receipt = said?.message?.parts?.find((p) => p?.mediaType === MEDIA_TYPE)?.text;
  return typeof receipt === "string" ? { receipt } : { refused: "what answers there gives no receipt, so it is no door of Stem Cell" };
}
