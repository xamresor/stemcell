// The desk's memory and its words. Pure functions over one small store, so the suite argues with them
// without a wire.
//
// Commands about offers are plain Telegram commands, not inline buttons: `/send_486562` is a tappable link in any client,
// needs no callback plumbing in the gateway, and reads the same in the chat history as it did when pressed. A question
// of another worker has buttons, because the inbox holds it and knows no command.
import { createHash } from "node:crypto";

export interface Pending {
  id: string;
  title: string;
  url: string;
  why: string;
  letter: string;
  /** the offered price (or the low end of a range), or null — then the owner must name one */
  cost: number | null;
  /** the high end when the offer is a range — GetaPro's «Cenu diapazons» */
  costTo?: number;
  /** how the price was reached: the market estimate and its reasoning, shown to the owner */
  basis?: string;
  askedAt: string;
  state: "waiting" | "sending";
  /** which press is being sent — so a retry of that press asks again, and another press does not */
  sendKey?: string;
}

export interface SentRow { id: string; title: string; cost: number | null; costTo?: number; at: string; position?: number; total?: number }

export interface Store {
  pending: Record<string, Pending>;
  sent: SentRow[];
  dropped: string[];
  found: { lastAt: string; byDay: Record<string, number> };
}

export const emptyStore = (): Store => ({ pending: {}, sent: [], dropped: [], found: { lastAt: "", byDay: {} } });

/** The price the letter itself offers for its first step: the first «N EUR» / «N €» that is not an hourly rate. */
export function costOf(letter: string): number | null {
  for (const m of letter.matchAll(/(\d{2,5})\s*(?:EUR|€)(?!\s*\/\s*h)/gi)) return Number(m[1]);
  return null;
}

/** «25000» or «25000–55000», the way the owner reads a price */
export function priceText(cost: number | null, costTo?: number): string {
  if (cost === null) return "цена не названа";
  const f = (n: number) => n.toLocaleString("ru-RU").replace(/\u00a0/g, " ");
  return costTo !== undefined && costTo !== cost ? `${f(cost)}–${f(costTo)} €` : `${f(cost)} €`;
}

export type Command =
  | { kind: "send"; id: string; cost?: number; costTo?: number }
  | { kind: "drop"; id: string }
  | { kind: "letter"; id: string }
  | { kind: "status" }
  | { kind: "help" };

export function commandOf(text: string): Command {
  const t = text.trim();
  // /send_<id> · /send_<id>_<price> · /send_<id>_<from>_<to> — underscores, because a Telegram command is
  // only tappable while it is [a-z0-9_]
  const send = /^\/send_(\d+)(?:_(\d{1,5}))?(?:_(\d{1,5}))?(?:@\w+)?$/i.exec(t);
  if (send) {
    const a = send[2] ? Number(send[2]) : undefined;
    const b = send[3] ? Number(send[3]) : undefined;
    if (a !== undefined && b !== undefined) return { kind: "send", id: send[1]!, cost: Math.min(a, b), costTo: Math.max(a, b) };
    return { kind: "send", id: send[1]!, ...(a !== undefined ? { cost: a } : {}) };
  }
  const drop = /^\/drop_(\d+)(?:@\w+)?$/i.exec(t);
  if (drop) return { kind: "drop", id: drop[1]! };
  const letter = /^\/letter_(\d+)(?:@\w+)?$/i.exec(t);
  if (letter) return { kind: "letter", id: letter[1]! };
  if (/^\/?(status|статус|kakoj status|какой статус)\b/i.test(t) || /статус|status/i.test(t)) return { kind: "status" };
  return { kind: "help" };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function offerText(p: Pending): string {
  const price = p.cost !== null ? `${priceText(p.cost, p.costTo)}${p.basis ? `\nкак считала: ${p.basis}` : ""}` : "оценки нет";
  const send =
    p.cost === null
      ? `/send_${p.id}_200 — отправить, цену впиши сам`
      : p.costTo !== undefined
        ? `/send_${p.id} — отправить вилку ${priceText(p.cost, p.costTo)}\n/send_${p.id}_${p.cost}_${p.costTo} — своя вилка: поменяй числа\n/send_${p.id}_${p.cost} — одной ценой`
        : `/send_${p.id} — отправить за ${priceText(p.cost)}\n/send_${p.id}_${p.cost} — своя цена: поменяй число`;
  return clip(`🆕 ${p.title}\n${p.url}\nпочему подошло: ${p.why}\nцена: ${price}\n\n${p.letter}\n\n${send}\n/drop_${p.id} — пропустить`, 4000);
}

export interface Brief { title: string; url: string; why: string; pay: string; cost: number | null; costTo?: number }

/** An order in a few lines: what it is, what they pay, what we would ask. */
export function briefText(b: Brief): string {
  const pay = !b.pay || b.pay === "unknown" ? "не указано" : b.pay;
  const price = b.cost !== null ? priceText(b.cost, b.costTo) : "оценки нет";
  return [`🛠 ${b.title}`, clip(b.why, 160), `Платят: ${pay}. Моя цена: ${price}`, b.url].filter(Boolean).join("\n");
}

export function localTime(iso: string, timeZone: string): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("ru-RU", { timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}

export function dayOf(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

export function statusText(s: Store, nowIso: string, timeZone: string): string {
  const today = s.found.byDay[dayOf(nowIso, timeZone)] ?? 0;
  const waiting = Object.values(s.pending);
  const lines = [
    "Статус GetaPro-бота",
    `Сайт смотрю: 08–18 каждые 5 минут, вечером и рано утром каждые 15, ночью каждые 30. Новые заказы последний раз: ${localTime(s.found.lastAt, timeZone)}, сегодня найдено: ${today}`,
    waiting.length ? `Ждут решения: ${waiting.length}` : "Ждут решения: нет",
    ...waiting.slice(0, 5).map((p) => `• ${clip(p.title, 50)} — /send_${p.id} · /drop_${p.id}${p.state === "sending" ? " (отправляю)" : ""}`),
    s.sent.length ? `Отправлено: ${s.sent.length}` : "Отправлено: пока ничего",
    ...s.sent.slice(0, 5).map((r) => `• ${clip(r.title, 50)} — ${priceText(r.cost, r.costTo)}${r.position ? `, ${r.position}-й из ${r.total}` : ""}`),
  ];
  return lines.join("\n");
}

export interface Button { text: string; code: string }

/** A code as the inbox reads it (human-inbox/steps/ask.mjs); a worker does not import another one, and a test holds them together. */
export function buttonsFor(question: Record<string, unknown>): Button[] {
  const id = String(question["id"] ?? "").trim();
  const options = Array.isArray(question["options"]) ? question["options"].map(String).filter(Boolean) : [];
  const labels = (question["labels"] ?? {}) as Record<string, string>;
  if (!id || options.length < 2) return []; // the inbox does not take it either
  const name = createHash("sha256").update(id).digest("hex").slice(0, 12);
  return options.map((o, i) => ({ text: labels[o] ?? o, code: `${name}:${i}` }));
}

export const HELP = "Я понимаю: «статус», /send_<id> (или /send_<id>_<цена>, или вилкой /send_<id>_<от>_<до>), /drop_<id>, /letter_<id> (показать письмо). Новые подходящие заказы пришлю сама.";
