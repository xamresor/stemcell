// step "desk" — the owner's desk in Telegram: what is waiting goes out, what the owner presses comes back.
//
// Four inlets, one job. Which one this run is about is the envelope's type (given by layer 2, never guessed):
//   task.human.decision_requested  → a GetaPro letter becomes an offer with /send and /drop; anything else is shown with
//                                    its answers as buttons, and a press goes to the inbox, which holds the question
//   task.comms.telegram_message    → the owner's command; any other chat is ignored on the record
//   task.leads.collected           → counted, so «статус» can say when new jobs last appeared
//   task.leads.bid_sent            → the outcome of a send, told to the owner
// The store is this cell's own file; nothing here reads another cell's out/.
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { HELP, briefText, buttonsFor, commandOf, costOf, dayOf, emptyStore, offerText, priceText, statusText, type Button, type Store } from "./desk.js";
import { readJson, writeJsonAtomic } from "./json-file.js";

/** `timezone` is the organism's (config/organism.json); `timeZone` is this cell's own older key and wins. */
interface Config { ownerChatId?: number; timeZone?: string; timezone?: string; brief?: boolean }

type Emit = { type: string; payload: Record<string, unknown>; idempotency_key: string };

export function storeFile(ctx: StepContext): string {
  return join(ctx.paths.cellOut, "desk.json");
}

export function desk(ctx: StepContext, store: Store, nowIso: string): { emit: Emit[]; note: string } {
  const cfg = ctx.config as Config;
  const owner = Number(cfg.ownerChatId);
  const tz = cfg.timeZone ?? cfg.timezone ?? "Europe/Riga";
  const input = ctx.input;
  const say = (text: string, key: string, buttons: Button[] = []): Emit => ({ type: "task.comms.telegram_reply_requested", payload: { chat_id: owner, text, ...(buttons.length ? { buttons } : {}) }, idempotency_key: `desk:${key}` });

  switch (ctx.type) {
    case "task.leads.collected": {
      const fresh = Array.isArray(input["fresh"]) ? (input["fresh"] as unknown[]).length : 0;
      if (fresh > 0) {
        const day = dayOf(nowIso, tz);
        store.found.byDay = { [day]: (store.found.byDay[day] ?? 0) + fresh };
        store.found.lastAt = nowIso;
      }
      return { emit: [], note: `counted ${fresh} new job(s) from ${String(input["source"] ?? "?")}` };
    }

    case "task.human.decision_requested": {
      const subject = (input["subject"] ?? {}) as { listing?: string; url?: string };
      const url = String(subject.url ?? "");
      const isGetapro = input["askedBy"] === "lead-letter" && (input["source"] === "getapro" || url.includes("getapro.lv"));
      const detail = String(input["detail"] ?? "");
      const why = /почему подошло: (.*)/.exec(detail)?.[1] ?? "";
      const pay = /оплата по объявлению: (.*)/.exec(detail)?.[1] ?? "";
      const title = String(input["title"] ?? subject.listing ?? "").replace(/^Отклик на «(.*)»$/, "$1");
      // The price comes from lead-letter's offer (market minus the undercut, 2026-11-03); a letter from an older
      // release has none, and then the first sum in its text is the old fallback.
      const offer = (input["offer"] ?? null) as { cost?: number; costTo?: number; basis?: string; marketFrom?: number; marketTo?: number; undercut?: number } | null;
      const offered = offer && Number.isInteger(offer.cost) ? offer : null;
      const range = offered && Number.isInteger(offered.costTo) && offered.costTo !== offered.cost ? { costTo: Number(offered.costTo) } : {};
      if (!isGetapro || typeof input["letter"] !== "string" || !subject.listing) {
        const order = cfg.brief === true && input["askedBy"] === "lead-letter" && typeof input["letter"] === "string";
        const text = order
          ? briefText({ title, url, why, pay, cost: offered ? Number(offered.cost) : null, ...range })
          : `✋ ${String(input["title"] ?? "нужно решение")}\n${detail.slice(0, 3000)}`;
        const buttons = buttonsFor(input);
        const key = `ask:${String(input["id"] ?? nowIso)}`;
        if (buttons.length) return { emit: [say(text, key, buttons)], note: "shown, and the inbox takes the answer" };
        return { emit: [say(`${text}\n\n(это решается в консоли, не здесь)`, key)], note: "shown, not actionable here" };
      }
      const id = String(subject.listing);
      const p = {
        id,
        title,
        url,
        why,
        letter: String(input["letter"]),
        cost: offered ? Number(offered.cost) : costOf(String(input["letter"])),
        ...range,
        ...(offered?.basis ? { basis: `рынок ${offered.marketFrom}–${offered.marketTo} € минус ${Math.round((offered.undercut ?? 0.1) * 100)}% · ${offered.basis}` } : {}),
        askedAt: nowIso,
        state: "waiting" as const,
      };
      store.pending[id] = p;
      const short = `${briefText({ ...p, pay })}\n\n/send_${id} — отправить\n/letter_${id} — показать письмо\n/drop_${id} — пропустить`;
      return { emit: [say(cfg.brief === true && p.cost !== null ? short : offerText(p), `offer:${id}`)], note: `offered ${id}` };
    }

    case "task.leads.bid_sent": {
      const id = String(input["jobId"] ?? "");
      const p = store.pending[id];
      const title = String(input["title"] || p?.title || id);
      if (input["ok"] === true) {
        delete store.pending[id];
        const cost = Number(input["cost"] ?? NaN);
        const row = { id, title, cost: Number.isFinite(cost) ? cost : (p?.cost ?? null), ...(input["costTo"] ? { costTo: Number(input["costTo"]) } : {}), at: nowIso, ...(input["position"] ? { position: Number(input["position"]), total: Number(input["total"]) } : {}) };
        store.sent = [row, ...store.sent].slice(0, 200);
        const where = row.position ? `, ${row.position}-й из ${row.total}` : "";
        return { emit: [say(`✅ Отправила отклик на «${title}» — ${priceText(row.cost, row.costTo)}${where}\n${String(input["url"] ?? "")}`, `sent:${id}`)], note: `sent ${id}` };
      }
      if (p) p.state = "waiting";
      return { emit: [say(`❌ Отклик на «${title}» не ушёл: ${String(input["why"] ?? "без причины")}`, `failed:${id}:${nowIso}`)], note: `failed ${id}` };
    }

    case "task.comms.telegram_message": {
      if (Number(input["chat_id"]) !== owner) return { emit: [], note: `ignored a message from chat ${String(input["chat_id"])} — not the owner` };
      const key = `msg:${String(input["update_id"] ?? nowIso)}`;
      const cmd = commandOf(String(input["text"] ?? ""));
      if (cmd.kind === "status") return { emit: [say(statusText(store, nowIso, tz), key)], note: "status" };
      if (cmd.kind === "help") return { emit: [say(HELP, key)], note: "help" };
      const p = store.pending[cmd.id];
      if (!p) return { emit: [say(`Заказа ${cmd.id} среди ждущих нет — может, уже отправлен или пропущен. «статус» покажет, что ждёт.`, key)], note: `unknown ${cmd.id}` };
      if (cmd.kind === "letter") return { emit: [say(offerText(p), key)], note: `letter ${p.id}` };
      if (cmd.kind === "drop") {
        delete store.pending[cmd.id];
        store.dropped = [cmd.id, ...store.dropped].slice(0, 500);
        return { emit: [say(`Пропустила «${p.title}».`, key)], note: `dropped ${cmd.id}` };
      }
      const cost = cmd.cost ?? p.cost;
      // the owner's own number replaces the offer whole: «/send_1_900» is one price, not the low end of the old range
      const costTo = cmd.cost !== undefined ? cmd.costTo : p.costTo;
      if (cost === null) return { emit: [say(`В письме нет цены — пришли /send_${p.id}_<цена>, например /send_${p.id}_200.`, key)], note: `no price for ${p.id}` };
      // Keyed by the PRESS, not by the job and the price: after a failed send the owner presses the same
      // command again, and a key without the press would be dropped on the wire as a repeat of the first.
      const sendKey = `send:${p.id}:${cost}:${costTo ?? ""}:${String(input["update_id"] ?? nowIso)}`;
      if (p.state === "sending" && p.sendKey !== sendKey) return { emit: [say(`«${p.title}» уже отправляется, жду ответа GetaPro.`, key)], note: `already sending ${p.id}` };
      p.state = "sending";
      p.sendKey = sendKey;
      return {
        emit: [{ type: "task.leads.bid_send_requested", payload: { jobId: p.id, cost, ...(costTo !== undefined ? { costTo } : {}), message: p.letter, title: p.title, url: p.url }, idempotency_key: sendKey }],
        note: `send ${p.id} for ${priceText(cost, costTo)}`,
      };
    }
  }
  return { emit: [], note: `nothing to do with ${ctx.type}` };
}

export default async function deskStep(ctx: StepContext): Promise<StepResult> {
  const owner = Number((ctx.config as Config).ownerChatId);
  if (!Number.isFinite(owner) || owner === 0) return { needsHuman: "config.ownerChatId is not set — the desk does not know whose chat it is" };
  const file = storeFile(ctx);
  const store: Store = { ...emptyStore(), ...readJson<Partial<Store>>(file, {}) };
  const { emit, note } = desk(ctx, store, new Date().toISOString());
  writeJsonAtomic(file, store);
  return { output: { emit, note }, evidence: [file] };
}
