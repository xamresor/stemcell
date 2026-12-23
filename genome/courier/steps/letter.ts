// step "letter" — what happens to a letter now: it goes, it lies for some minutes, or a person is asked.
//
// Four messages come here. A letter to take out; a person's decision about one; the note "its time has come" that this
// worker sent itself; and a pressed "stop". Every one may come twice, when the process died before it was settled. So
// what was decided is kept with the letter, and each thing that leaves here carries the letter's name as its key: the
// second time the queue drops it.
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { inWords } from "./in-words.js";
import { readJson, writeJsonAtomic } from "./json-file.js";
import { chanceOf, isSample, nameOf, recordOf, tidy, type Approval, type Content, type Letter } from "./letters.js";
import { fill, ownChat, readPlaces, type Ask, type Place } from "./places.js";
import { wordsFor, type Words } from "./words.js";

export interface Config {
  places?: unknown;
  ask?: Ask;
  holdMinutes?: number;
  language?: string;
  timezone?: string;
  /** where the owner answers when a place has no buttons */
  answerPage?: string;
  /** a minute of the owner's, in dollars: a question takes about one (config/organism.json) */
  prices?: { minute?: number };
}

interface Emit {
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  after_ms?: number;
  trace?: string;
}

/** What the next two steps go by. `go` is there only for a place behind an outside service. */
export interface Next {
  emit: Emit[];
  go?: { server: string; tool: string; args: unknown };
  /** the letter that `go` takes out */
  letter?: string;
  approved?: Approval;
  note?: string;
}

/** A stop pressed in the last second is read with the next look into the chat, so a letter waits a little longer than it says. */
export const GRACE_MS = 90_000;
/** Later than this it is something old, and a person says whether it still makes sense. */
const LATE_MS = 3_600_000;
const HOLD_MINUTES = 5;
const MINUTE_USD = 0.5;
const STOP = "stop:";
/** The options of the question. Only the words on the buttons are in the owner's language. */
const [SEND, CORRECT, NO] = ["send", "correct", "no"] as const;

export const lettersFile = (ctx: Pick<StepContext, "paths">): string => join(ctx.paths.cellOut, "letters.json");
export const readLetters = (ctx: Pick<StepContext, "paths">): Letter[] => readJson<Letter[]>(lettersFile(ctx), []);
export const keepLetters = (ctx: Pick<StepContext, "paths">, letters: Letter[], nowMs: number): void => writeJsonAtomic(lettersFile(ctx), tidy(letters, nowMs));

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const addressee = (l: Content): string => (l.address ? `${l.address} (${l.to})` : l.to);

/** Something only a person can put right. Nothing is written down, and the same message may be run again after that. */
class ForPerson extends Error {}

class Desk {
  letters: Letter[];
  private readonly cfg: Config;
  private readonly words: Words;
  private readonly book: Map<string, Place>;
  private readonly chat: ReturnType<typeof ownChat>;
  private readonly key: string;
  private readonly at: string;

  constructor(
    private readonly ctx: StepContext,
    private readonly nowMs: number,
  ) {
    this.cfg = ctx.config as Config;
    this.words = wordsFor(this.cfg.language);
    this.book = this.readBook();
    this.chat = ownChat(this.book);
    this.letters = readLetters(ctx);
    this.key = ctx.messageKey ?? ctx.runId;
    this.at = new Date(nowMs).toISOString();
  }

  next(): Next {
    switch (this.ctx.type) {
      case "task.comms.send_requested":
        return this.came();
      case "task.comms.letter_due":
        return this.due();
      case "task.human.decided":
        return this.decided();
      case "task.comms.answered":
        return this.pressed();
      default:
        throw new ForPerson(`the courier does not know what to do with ${this.ctx.type}`);
    }
  }

  private came(): Next {
    const { to, text, address, subject, buttons, words_for, ...fields } = this.ctx.input;
    const content: Content = {
      key: this.key,
      to: str(to),
      ...(str(address) ? { address: str(address) } : {}),
      ...(str(subject) ? { subject: str(subject) } : {}),
      text: this.wholeText(str(to), str(text), fields),
      ...(Object.keys(fields).length ? { fields } : {}),
    };
    if (!content.text) throw new ForPerson(`${this.ctx.source ?? "somebody"} asked to send nothing to "${content.to}"`);
    const place = this.placeOf(content);
    const l = this.letters.find((x) => x.id === nameOf(content)) ?? this.routed(content, place);
    if (l.route === "ask") return this.ask(l, this.words.ask(addressee(l)));
    if (l.route === "hold") return this.hold(l);
    return this.take(l, place, { buttons, words_for });
  }

  /** What goes to a partner's machine is a table. It becomes part of the letter's words, so whoever reads the letter has read it. */
  private wholeText(to: string, text: string, fields: Record<string, unknown>): string {
    if (this.book.get(to)?.kind !== "partner") return text;
    const kind = str(fields.kind);
    if (!kind || !isTable(fields[kind])) throw new ForPerson(`"${to}" is a partner's machine, and it takes {kind: "order", order: {…}}. ${this.ctx.source ?? "Somebody"} sent ${kind ? `no table "${kind}"` : "no kind"}`);
    return [text, inWords({ [kind]: fields[kind] })].filter(Boolean).join("\n\n");
  }

  /** The one place where it is decided whether somebody has to look at a letter. */
  private routed(content: Content, place: Place): Letter {
    const { trust, source, trace } = this.ctx;
    const [id, from] = [nameOf(content), source ?? "?"];
    const why = place.own ? "" : this.whyNotAsked(place, id, from);
    const asks = why === undefined;
    const minutes = asks || place.own || !this.chat ? 0 : (place.holdMinutes ?? this.cfg.holdMinutes ?? HOLD_MINUTES);
    const rule = [`${place.name}: ${why}`, ...(minutes ? [`it lay for ${minutes} min, and nobody stopped it`] : [])].join("; ");
    return {
      ...content,
      id,
      from,
      ...(trust ? { trust } : {}),
      ...(trace ? { trace } : {}),
      route: asks ? "ask" : minutes ? "hold" : "now",
      state: "open",
      at: this.at,
      ...(minutes ? { due: new Date(this.nowMs + minutes * 60_000).toISOString() } : {}),
      ...(asks || place.own ? {} : { approved: { rule } }),
    };
  }

  /** Why a letter needs no person, for its receipt. Undefined: it needs one. */
  private whyNotAsked(place: Place, id: string, from: string): string | undefined {
    const level = this.ctx.trust?.level;
    const mode = place.ask ?? this.cfg.ask ?? "unverified";
    if (level === "quarantined" || mode === "always") return undefined;
    if (mode === "never") return "nobody is asked (ask = never)";
    if (level === "high") return "its content is vouched for";
    if (place.mistake === undefined || isSample(id)) return undefined;
    // The price of a mistake (2026-12-23): a person is asked when that is cheaper than what a wrong letter may cost.
    const record = recordOf(this.letters, from, place.name);
    const [loss, question] = [chanceOf(record) * place.mistake, this.cfg.prices?.minute ?? MINUTE_USD];
    return loss > question ? undefined : `${record.wrong} of the ${record.looked} letters by ${from} that a person has read were wrong, so this one may cost $${loss.toFixed(2)}, and a question costs $${question.toFixed(2)}`;
  }

  private due(): Next {
    const l = this.waiting(this.ctx.input.letter);
    if (!l) return { emit: [], note: "it was stopped, or it has left" };
    const due = Date.parse(l.due ?? l.at);
    if (this.nowMs - due > LATE_MS + GRACE_MS) return this.ask({ ...l, route: "ask" }, this.words.late(addressee(l), `${l.due!.slice(0, 10)} ${this.clock(due)}`));
    return this.take(l, this.placeOf(l));
  }

  private decided(): Next {
    const { subject, chose, decidedBy, decidedAt, text } = this.ctx.input as { subject?: { kind?: unknown; letter?: unknown }; chose?: unknown; decidedBy?: unknown; decidedAt?: unknown; text?: unknown };
    if (subject?.kind !== "letter") return { emit: [], note: "a decision about something else" };
    const l = this.waiting(subject.letter);
    if (!l) return { emit: [], note: "there is no such letter waiting" };
    const by = str(decidedBy) || "?";
    const approved: Approval = { by, ...(decidedAt ? { at: String(decidedAt) } : {}), ...(this.ctx.cause ? { run: this.ctx.cause } : {}) };
    if (chose === SEND) {
      if (nameOf(l) !== l.id) throw new ForPerson(`the letter to ${addressee(l)} is not the one that was shown: its words were changed in ${lettersFile(this.ctx)}. It did not leave`);
      return this.take({ ...l, approved }, this.placeOf(l));
    }
    if (chose === CORRECT && str(text)) {
      this.close(l, "corrected");
      return this.ask(this.corrected(l, str(text), by), this.words.ask(addressee(l)));
    }
    this.close(l, "refused");
    return { emit: [] };
  }

  /** Other words are another letter, so the yes to it is asked for again. They are the person's own, so nothing is said about trust. */
  private corrected(l: Letter, text: string, by: string): Letter {
    const { to, address, subject, fields, trace } = l;
    const content: Content = { key: this.key, to, ...(address ? { address } : {}), ...(subject ? { subject } : {}), text, ...(fields ? { fields } : {}) };
    const id = nameOf(content);
    return this.letters.find((x) => x.id === id) ?? { ...content, id, from: by, ...(trace ? { trace } : {}), route: "ask", state: "open", at: this.at };
  }

  private pressed(): Next {
    const code = str(this.ctx.input.code);
    const l = code.startsWith(STOP) ? this.letters.find((x) => x.id === code.slice(STOP.length)) : undefined;
    if (!l) return { emit: [], note: "an answer to somebody else" };
    if (this.waiting(l.id)) this.close(l, "stopped");
    const stopped = this.letters.find((x) => x.id === l.id)!.state === "stopped";
    return { emit: this.tellOwner(l, stopped ? this.words.stopped(addressee(l)) : this.words.gone(addressee(l)), { key: `${stopped ? "stopped" : "late"}:${l.id}` }) };
  }

  /** Out it goes. Whoever takes it gets the letter's name as the key, so it goes once. */
  private take(l: Letter, place: Place, o: { buttons?: unknown; words_for?: unknown } = {}): Next {
    const buttons = Array.isArray(o.buttons) ? (o.buttons as { text: string; code: string }[]) : [];
    const text = buttons.length && place.kind !== "telegram" ? `${l.text}\n\n${this.words.answerOn(this.cfg.answerPage ?? "", buttons.map((b) => b.text).join(" / "))}` : l.text;
    if (place.kind === "tool") {
      this.put(l); // it has left when the service has said so: conclude.ts
      return { emit: [], go: { server: place.server, tool: place.tool, args: this.argsFor(place, { ...l, text }) }, letter: l.id, ...(l.approved ? { approved: l.approved } : {}) };
    }
    this.close(l, "gone");
    const said = { ...(place.own ? { own: true } : {}), ...(l.approved ? { approved: l.approved } : {}) };
    const more = { idempotency_key: `letter:${l.id}`, ...(l.trace ? { trace: l.trace } : {}) };
    if (place.kind === "mail") {
      return { emit: [{ type: "task.comms.mail_send_requested", payload: { to: place.mail === "*" ? l.address : place.mail, subject: l.subject ?? "", text, ...said }, ...more }] };
    }
    if (place.kind === "partner") {
      const { kind, answers, ...tables } = l.fields as { kind: string; answers?: unknown };
      const payload = { partner: place.partner, kind, body: (tables as Record<string, unknown>)[kind], text: l.text, ...(l.subject ? { subject: l.subject } : {}), ...(answers !== undefined ? { answers } : {}), ...said };
      return { emit: [{ type: "task.partner.send_requested", payload, ...more }] };
    }
    const keys = { ...(buttons.length ? { buttons } : {}), ...(o.words_for !== undefined ? { words_for: o.words_for } : {}) };
    return { emit: [{ type: "task.comms.telegram_reply_requested", payload: { chat_id: place.chat, text: l.subject ? `${l.subject}\n\n${text}` : text, ...keys, ...said }, ...more }] };
  }

  private ask(l: Letter, title: string): Next {
    this.put(l);
    const w = this.words;
    const doubt = l.trust?.level === "quarantined" ? w.poisoned : l.trust?.level === "low" ? w.unchecked(l.trust.reasons) : "";
    // a table is not corrected by typing over it: whoever made it makes another one
    const words = this.book.get(l.to)?.kind !== "partner";
    const detail = [w.from(l.from), ...(l.subject ? [w.subject(l.subject)] : []), "", l.text, ...(doubt ? ["", doubt] : [])].join("\n");
    return {
      emit: [
        {
          type: "task.human.decision_requested",
          payload: {
            id: `letter:${l.id}`,
            title,
            detail,
            options: words ? [SEND, CORRECT, NO] : [SEND, NO],
            labels: { [SEND]: w.send, [CORRECT]: w.correct, [NO]: w.no },
            ...(words ? { words_for: CORRECT, words_from: l.text } : {}),
            askedBy: l.from,
            subject: { kind: "letter", letter: l.id },
          },
          idempotency_key: `ask:${l.id}`,
          ...(l.trace ? { trace: l.trace } : {}),
        },
      ],
    };
  }

  private hold(l: Letter): Next {
    this.put(l);
    const due = Date.parse(l.due!);
    const text = [this.words.goes(addressee(l), this.clock(due)), "", ...(l.subject ? [this.words.subject(l.subject), ""] : []), l.text].join("\n");
    return {
      emit: [
        ...this.tellOwner(l, text, { key: `hold:${l.id}`, buttons: [{ text: this.words.stop, code: `${STOP}${l.id}` }] }),
        { type: "task.comms.letter_due", payload: { letter: l.id }, idempotency_key: `due:${l.id}`, after_ms: Math.max(1000, due + GRACE_MS - this.nowMs) },
      ],
    };
  }

  private tellOwner(l: Letter, text: string, o: { key: string; buttons?: { text: string; code: string }[] }): Emit[] {
    if (!this.chat) return [];
    const payload = { chat_id: this.chat.chat, text, own: true, ...(o.buttons ? { buttons: o.buttons } : {}) };
    return [{ type: "task.comms.telegram_reply_requested", payload, idempotency_key: o.key, ...(l.trace ? { trace: l.trace } : {}) }];
  }

  /** One that is still here, or that this very message has closed before the process died. */
  private waiting(id: unknown): Letter | undefined {
    return this.letters.find((l) => l.id === id && (l.state === "open" || l.closedBy === this.key));
  }

  private placeOf(l: Content): Place {
    const place = this.book.get(l.to);
    if (!place) throw new ForPerson(`"${l.to}" is not in the address book, so nothing went there. It has ${[...this.book.keys()].join(", ") || "nobody yet"}: stem-cell place add ${l.to || "<name>"}`);
    if (place.kind === "mail" && place.mail === "*" && !/^\S+@\S+$/.test(l.address ?? "")) {
      throw new ForPerson(`a letter to "${l.to}" names its address itself, and this one has ${l.address ? `"${l.address}"` : "none"}`);
    }
    if (place.kind === "tool") this.argsFor(place, l); // before a person is asked about a letter that could not leave
    return place;
  }

  private argsFor(place: Place & { kind: "tool" }, l: Content): unknown {
    return this.asked(() => fill(place.args, { ...l.fields, text: l.text, subject: l.subject ?? "", address: l.address }));
  }

  private readBook(): Map<string, Place> {
    return this.asked(() => readPlaces(this.cfg.places));
  }

  private asked<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      throw new ForPerson((e as Error).message);
    }
  }

  private put(l: Letter): void {
    this.letters = this.letters.some((x) => x.id === l.id) ? this.letters.map((x) => (x.id === l.id ? l : x)) : [...this.letters, l];
  }

  private close(l: Letter, state: Letter["state"]): void {
    this.put({ ...l, state, closedBy: this.key, closedAt: this.at });
  }

  private clock(ms: number): string {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: this.cfg.timezone ?? "UTC" }).format(ms);
  }
}

export function letter(ctx: StepContext, nowMs: number): StepResult {
  try {
    const desk = new Desk(ctx, nowMs);
    const next = desk.next();
    keepLetters(ctx, desk.letters, nowMs);
    return { output: next };
  } catch (e) {
    if (e instanceof ForPerson) return { needsHuman: e.message };
    throw e;
  }
}

export default async function step(ctx: StepContext): Promise<StepResult> {
  return letter(ctx, Date.now());
}
