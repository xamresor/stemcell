// step "bridge" — a parcel goes to a partner's machine, or something has come from there.
//
// Every message may come twice, when the process died before it was settled. So a parcel is written down before it leaves,
// and its name is made of the message that asked for it: the second time the same bytes go, and the other side counts
// them once. What has come is written down with the message that brought it, for the same reason.
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readBook, type Partner } from "./book.js";
import { carry, type Said } from "./carry.js";
import { inWords } from "./in-words.js";
import { CARD, HELLO, MEDIA_TYPE, RECEIPT, fingerprintOf, isReceiptFor, nameFor, pack, publicKeyOf, receiptFor, unpack, type Parcel } from "./parcel.js";
import { Shelf, type Kept } from "./shelf.js";
import { wordsFor } from "./words.js";

interface Config {
  me?: { name?: string };
  partners?: unknown;
  confirmHours?: number;
  language?: string;
}

interface Emit {
  type: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  after_ms?: number;
  trace?: string;
}

export interface World {
  /** STEM_CELL_KEY */
  secret: string;
  nowMs: number;
  carry(url: string, id: string, parcel: string): Promise<Said>;
}

const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
/** Older than this, the owner looks at it: somebody may be sending again what he once caught. */
const OLD_MS = 30 * DAY;
const GIVE = "give";

/** The first eight signs are enough for a person to name it. */
export const short = (id: string): string => id.slice(0, 8);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const quiet = (note: string): StepResult => ({ output: { emit: [], note } });

/** Something only a person can put right. */
class ForPerson extends Error {}

class Desk {
  private readonly cfg: Config;
  private readonly book: Map<string, Partner>;
  private readonly shelf: Shelf;
  private readonly key: string;
  private readonly at: string;
  private readonly own: string;

  constructor(
    private readonly ctx: StepContext,
    private readonly world: World,
  ) {
    this.cfg = ctx.config as Config;
    this.book = this.asked(() => readBook(this.cfg.partners));
    this.shelf = new Shelf(ctx.paths.cellOut);
    this.key = ctx.messageKey ?? ctx.runId;
    this.at = new Date(world.nowMs).toISOString();
    if (!world.secret) throw new ForPerson("this machine has no key yet, so nobody could know it: stem-cell partner card");
    this.own = this.asked(() => publicKeyOf(world.secret));
  }

  next(): StepResult | Promise<StepResult> {
    const { type, input } = this.ctx;
    switch (type) {
      case "task.partner.send_requested":
        return input.again === undefined ? this.send() : this.again(input.again);
      case "task.partner.receipt_due":
        return this.due();
      case "task.partner.parcel_came":
        return this.came(str(input.parcel), { receipt: str(input.receipt) });
      case "task.comms.mail_feed":
        return this.mailCame();
      case "task.human.decided":
        return this.decided();
      default:
        throw new ForPerson(`this gateway does not know what to do with ${type}`);
    }
  }

  // ── out ──────────────────────────────────────────────────────────────────────

  private send(): Promise<StepResult> {
    const { partner, kind, body, text, subject, answers, approved } = this.ctx.input;
    const p = this.partner(partner);
    const id = nameFor(`parcel:${this.key}`);
    const packed = (): string => pack({ id, to: p.key, at: this.at, kind: str(kind), body: body as Parcel["body"], ...(answers !== undefined ? { answers: str(answers) } : {}) }, this.world.secret);
    const kept = this.shelf.read(id) ?? this.shelf.put(id, {
      way: "out",
      partner: p.name,
      kind: str(kind),
      at: this.at,
      parcel: this.asked(packed),
      letter: { subject: str(subject), text: str(text) || inWords({ [str(kind)]: body }) },
      ...(approved !== undefined ? { approved } : {}),
      ...(this.ctx.trace ? { trace: this.ctx.trace } : {}),
    });
    return this.take(id, kept, p, { sinceMs: this.world.nowMs, tries: 0 });
  }

  /** By hand, after whatever stood in the way has been repaired. The same parcel: if it did arrive, it counts once. */
  private again(id: unknown): Promise<StepResult> {
    const kept = this.shelf.read(id);
    if (kept?.way !== "out") throw new ForPerson(`this machine has sent no parcel ${str(id)}`);
    return this.take(str(id), kept, this.partner(kept.partner), { sinceMs: this.world.nowMs, tries: 0, once: this.key });
  }

  private async due(): Promise<StepResult> {
    const { id, since, tries } = this.ctx.input;
    const kept = this.shelf.read(id);
    if (!kept || kept.receipt) return quiet("it has been signed for");
    const p = this.partner(kept.partner);
    if (p.url) return this.take(str(id), kept, p, { sinceMs: Date.parse(str(since)), tries: Number(tries) });
    throw this.nobody(str(id), kept, `sent by mail on ${str(since).slice(0, 10)}, and in ${this.hours} hours their machine has not signed for it`);
  }

  private async take(id: string, kept: Kept, p: Partner, o: { sinceMs: number; tries: number; once?: string }): Promise<StepResult> {
    if (kept.receipt) return quiet("it has been signed for");
    if (!p.url) return { output: { emit: this.byMail(id, kept, p, o.once) } };
    const said = await this.world.carry(p.url, id, kept.parcel);
    if ("receipt" in said) {
      const receipt = this.asked(() => unpack(said.receipt));
      if (receipt.from !== p.key || receipt.to !== this.own || !isReceiptFor(receipt, kept.parcel)) throw this.nobody(id, kept, `what answers at ${p.url} is not the machine of ${p.name}: the receipt is signed with another key or is for something else`);
      this.shelf.put(id, { ...kept, receipt: said.receipt });
      return { output: { emit: [], signed: id }, did: { what: `${kept.kind} to a partner's machine`, to: `${p.name} (${p.url})`, content: unpack(kept.parcel).body } };
    }
    if ("refused" in said) throw this.nobody(id, kept, `their machine did not take it, and said "${said.refused}"`);
    if (this.world.nowMs - o.sinceMs >= this.hours * HOUR) throw this.nobody(id, kept, `nobody has answered at ${p.url} for ${this.hours} hours (${said.later})`);
    // in a minute, in four, in a quarter of an hour, and then once an hour
    const wait = Math.min(HOUR, MINUTE * 4 ** o.tries);
    const payload = { id, since: new Date(o.sinceMs).toISOString(), tries: o.tries + 1, ...(kept.approved !== undefined ? { approved: kept.approved } : {}) };
    return { output: { emit: [{ type: "task.partner.receipt_due", payload, idempotency_key: `due:${id}:${payload.since}:${payload.tries}`, after_ms: wait } satisfies Emit], note: `nobody was there (${said.later}), so it goes again in ${wait / MINUTE} min` } };
  }

  /** A letter that a person can read, with the parcel beside it for the machine. */
  private byMail(id: string, kept: Kept, p: Partner, once?: string): Emit[] {
    const key = `parcel:${id}${once ? `:${once}` : ""}`;
    const letter = kept.letter ?? { subject: "", text: "" };
    return [
      this.mail(p, { subject: letter.subject || `${kept.kind} ${short(id)}`, text: letter.text, file: `${kept.kind}-${short(id)}.jose`, parcel: kept.parcel, approved: kept.approved }, key),
      { type: "task.partner.receipt_due", payload: { id, since: this.at, tries: 0 }, idempotency_key: `due:${key}`, after_ms: this.hours * HOUR },
    ];
  }

  private mail(p: Partner, m: { subject: string; text: string; file: string; parcel: string; approved?: unknown }, key: string): Emit {
    const text = `${m.text}\n\n--\nThe attachment is for the Stem Cell of ${p.firm}. It says the same, signed by the machine of ${str(this.cfg.me?.name) || "the sender"} (${fingerprintOf(this.own)}).`;
    const payload = { to: p.mail, subject: m.subject, text, attachments: [{ name: m.file, type: MEDIA_TYPE, text: m.parcel }], ...(m.approved !== undefined ? { approved: m.approved } : {}) };
    return { type: "task.comms.mail_send_requested", payload, idempotency_key: key };
  }

  private nobody(id: string, kept: Kept, why: string): ForPerson {
    return new ForPerson(`the ${kept.kind} ${short(id)} to ${kept.partner}: ${why}. It is kept, and goes once more with: stem-cell partner again ${short(id)}`);
  }

  // ── in ───────────────────────────────────────────────────────────────────────

  private mailCame(): StepResult {
    const { attachments, from_email, message_id } = this.ctx.input;
    const parcels = (Array.isArray(attachments) ? (attachments as { type?: unknown; text?: unknown }[]) : []).filter((a) => a?.type === MEDIA_TYPE);
    if (!parcels.length) return quiet("a mail for somebody else");
    if (parcels.length > 1) throw new ForPerson(`a mail from ${str(from_email)} has ${parcels.length} parcels in it, and a machine sends one with each: ${str(message_id)}`);
    return this.came(str(parcels[0]!.text), { mail: str(message_id) });
  }

  private came(text: string, by: { receipt?: string; mail?: string }): StepResult {
    const parcel = this.asked(() => unpack(text));
    const p = [...this.book.values()].find((x) => x.key === parcel.from);
    if (!p) throw new ForPerson(`a parcel "${parcel.kind}" came, signed with a key that is not in the book (${fingerprintOf(parcel.from)}). Nothing was done with it. If you know them, ask for their card: stem-cell partner add <name> <card>`);
    if (parcel.kind === CARD) throw new ForPerson(`${p.name} sent a new card, so perhaps their address has changed. To take it: stem-cell partner add ${p.name} <the attached file>`);
    if (parcel.to !== this.own) throw new ForPerson(`a parcel "${parcel.kind}" from ${p.name} came here and is meant for another machine. Nothing was done with it`);
    return parcel.kind === RECEIPT ? this.signed(p, parcel, text) : this.took(p, parcel, text, by);
  }

  private signed(p: Partner, receipt: Parcel, text: string): StepResult {
    const kept = this.shelf.read(receipt.answers);
    if (kept?.way !== "out" || kept.partner !== p.name || !isReceiptFor(receipt, kept.parcel)) return quiet("a receipt for something that has not left from here");
    if (!kept.receipt) this.shelf.put(receipt.answers!, { ...kept, receipt: text });
    return { output: { emit: [], signed: receipt.answers } };
  }

  private took(p: Partner, parcel: Parcel, text: string, by: { receipt?: string; mail?: string }): StepResult {
    const { id, kind } = parcel;
    const had = this.shelf.read(id);
    if (had && had.parcel !== text) throw new ForPerson(`${p.name} has sent two different parcels under one name (${short(id)}). The first one counts, and nothing was done with the second`);
    const words = wordsFor(this.cfg.language);
    const doubts = [
      ...(p.takes.includes(kind) ? [] : [words.notTaken(p.name, kind)]),
      ...(this.world.nowMs - Date.parse(parcel.at) > OLD_MS ? [words.old(parcel.at.slice(0, 10))] : []),
    ];
    const kept: Kept = had ?? {
      way: "in",
      partner: p.name,
      kind,
      at: parcel.at,
      parcel: text,
      receipt: by.receipt || receiptFor(text, this.at, this.world.secret),
      ...(this.ctx.trace ? { trace: this.ctx.trace } : {}),
      state: kind === HELLO ? "left" : doubts.length ? "asked" : "given",
      by: this.key,
    };
    if (!had) this.shelf.put(id, kept);

    const emit: Emit[] = by.mail === undefined || !p.mail ? [] : [
      this.mail(p, { subject: `Received: ${kind} ${short(id)}`, text: `We have received your ${kind} ${short(id)}.`, file: `receipt-${short(id)}.jose`, parcel: kept.receipt!, approved: { rule: `${p.name}: what comes from a partner is signed for` } }, `receipt:${id}:${by.mail}`),
    ];
    // Come before with another message: it is signed for again, and that is all.
    if (kept.by === this.key && kept.state === "given") emit.push(this.give(id, kept));
    if (kept.by === this.key && kept.state === "asked") emit.push(this.ask(p, parcel, doubts));
    return { output: { emit }, trust: { level: "low", reasons: [`partner:${p.name}`] } };
  }

  /** To whoever takes such things here. An answer goes on with the story in which was asked. */
  private give(id: string, kept: Kept): Emit {
    const { kind, body, at, answers } = unpack(kept.parcel);
    const asked = this.shelf.read(answers);
    const known = asked?.partner === kept.partner;
    return {
      type: "task.partner.came",
      payload: { partner: kept.partner, kind, [kind]: body, id, at, ...(known ? { answers } : {}) },
      idempotency_key: `parcel:${id}`,
      ...(known && asked.trace ? { trace: asked.trace } : {}),
    };
  }

  private ask(p: Partner, { id, kind, body }: Parcel, doubts: string[]): Emit {
    const words = wordsFor(this.cfg.language);
    return {
      type: "task.human.decision_requested",
      payload: {
        id: `parcel:${id}`,
        title: words.ask(p.name, kind),
        detail: [inWords(body), "", ...doubts].join("\n"),
        options: [GIVE, "leave"],
        labels: { [GIVE]: words.give, leave: words.leave },
        askedBy: "partner-gateway",
        subject: { kind: "parcel", parcel: id },
      },
      idempotency_key: `ask:${id}`,
    };
  }

  private decided(): StepResult {
    const { subject, chose } = this.ctx.input as { subject?: { kind?: unknown; parcel?: unknown }; chose?: unknown };
    if (subject?.kind !== "parcel") return quiet("a decision about something else");
    const id = str(subject.parcel);
    const kept = this.shelf.read(id);
    if (!kept || !(kept.state === "asked" || kept.by === this.key)) return quiet("there is no such parcel waiting");
    const now = this.shelf.put(id, { ...kept, state: chose === GIVE ? "given" : "left", by: this.key });
    return { output: { emit: chose === GIVE ? [this.give(id, now)] : [] }, trust: { level: "low", reasons: [`partner:${kept.partner}`] } };
  }

  // ── both ─────────────────────────────────────────────────────────────────────

  private get hours(): number {
    return this.cfg.confirmHours ?? 24;
  }

  private partner(name: unknown): Partner {
    const p = this.book.get(str(name));
    if (!p) throw new ForPerson(`"${str(name)}" is no partner of this machine, so nothing went there. It has ${[...this.book.keys()].join(", ") || "none yet"}: stem-cell partner add ${str(name) || "<name>"} <their card>`);
    return p;
  }

  private asked<T>(f: () => T): T {
    try {
      return f();
    } catch (e) {
      throw new ForPerson((e as Error).message);
    }
  }
}

export async function bridge(ctx: StepContext, world: World): Promise<StepResult> {
  try {
    return await new Desk(ctx, world).next();
  } catch (e) {
    if (e instanceof ForPerson) return { needsHuman: e.message };
    throw e;
  }
}

export default async function step(ctx: StepContext): Promise<StepResult> {
  return bridge(ctx, { secret: process.env.STEM_CELL_KEY ?? "", nowMs: Date.now(), carry });
}
