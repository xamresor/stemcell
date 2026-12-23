// The address book: a name → where that is. It is the owner's, and it decides who may be written to.
export type Ask = "unverified" | "always" | "never";

interface Rules {
  /** the owner: never asked about, never held */
  own?: boolean;
  ask?: Ask;
  holdMinutes?: number;
  /** what one wrong letter to this place costs, in dollars. Then a question is asked only when it is the cheaper of the two */
  mistake?: number;
}

export type Place = { name: string } & Rules &
  (
    | { kind: "telegram"; chat: number }
    | { kind: "mail"; mail: string }
    | { kind: "tool"; server: string; tool: string; args: Record<string, unknown> }
    /** a machine in the book of the partner-gateway */
    | { kind: "partner"; partner: string }
  );

const ASKS: readonly string[] = ["unverified", "always", "never"];
const TAKES = ["telegram", "mail", "partner", "server", "tool", "args", "own", "ask", "holdMinutes", "mistake"];
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Throws with the place and what is wrong with it. */
export function readPlaces(raw: unknown): Map<string, Place> {
  if (!isTable(raw ?? {})) throw new Error("places must be a table: name → where");
  const book = new Map<string, Place>();
  for (const [name, p] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const no = (why: string): Error => new Error(`places.${name}: ${why}`);
    if (!isTable(p)) throw no("must be a table");
    const odd = Object.keys(p).find((k) => !TAKES.includes(k));
    if (odd) throw no(`does not know "${odd}"`);
    if (p.ask !== undefined && !ASKS.includes(p.ask as string)) throw no(`ask is one of ${ASKS.join(", ")}`);
    if (p.holdMinutes !== undefined && !(typeof p.holdMinutes === "number" && p.holdMinutes >= 0)) throw no("holdMinutes is a number, 0 for at once");
    if (p.mistake !== undefined && !(typeof p.mistake === "number" && p.mistake > 0)) throw no("mistake is what a wrong letter costs, in dollars");
    const rules: Rules = {
      ...(p.own === true ? { own: true } : {}),
      ...(p.ask !== undefined ? { ask: p.ask as Ask } : {}),
      ...(p.holdMinutes !== undefined ? { holdMinutes: p.holdMinutes as number } : {}),
      ...(p.mistake !== undefined ? { mistake: p.mistake as number } : {}),
    };
    const kinds = [p.telegram !== undefined, p.mail !== undefined, p.partner !== undefined, p.server !== undefined || p.tool !== undefined].filter(Boolean).length;
    if (kinds !== 1) throw no("needs one of the four: telegram, mail, partner, or server with tool");
    if (p.telegram !== undefined) {
      const chat = Number(p.telegram);
      if (!Number.isInteger(chat) || chat === 0) throw no("telegram is the number of a chat");
      book.set(name, { name, kind: "telegram", chat, ...rules });
    } else if (p.mail !== undefined) {
      if (typeof p.mail !== "string" || !(p.mail === "*" || /^\S+@\S+$/.test(p.mail))) throw no("mail is an address, or * when the letter names it");
      if (p.mail === "*" && rules.own) throw no("the owner has one address, not every one");
      book.set(name, { name, kind: "mail", mail: p.mail, ...rules });
    } else if (p.partner !== undefined) {
      if (typeof p.partner !== "string" || !p.partner) throw no("partner is a name from stem-cell partner");
      if (rules.own) throw no("a partner is somebody else, not the owner");
      book.set(name, { name, kind: "partner", partner: p.partner, ...rules });
    } else {
      if (typeof p.server !== "string" || typeof p.tool !== "string" || !isTable(p.args)) throw no("needs all of server, tool and args");
      book.set(name, { name, kind: "tool", server: p.server, tool: p.tool, args: p.args, ...rules });
    }
  }
  return book;
}

/** The place where the owner can press "stop": their own chat. */
export const ownChat = (book: Map<string, Place>): (Place & { kind: "telegram" }) | undefined =>
  [...book.values()].find((p): p is Place & { kind: "telegram" } => p.own === true && p.kind === "telegram");

/** `{{text}}` and the other blanks. One that stands alone keeps its type, and one that nobody filled is an error. */
export function fill(template: unknown, values: Record<string, unknown>): unknown {
  if (Array.isArray(template)) return template.map((t) => fill(t, values));
  if (isTable(template)) return Object.fromEntries(Object.entries(template).map(([k, t]) => [k, fill(t, values)]));
  if (typeof template !== "string") return template;
  const value = (blank: string): unknown => {
    if (values[blank] === undefined) throw new Error(`this place needs "${blank}", and the letter has none`);
    return values[blank];
  };
  const whole = /^\{\{(\w+)\}\}$/.exec(template);
  if (whole) return value(whole[1]!);
  return template.replace(/\{\{(\w+)\}\}/g, (_, blank: string) => String(value(blank)));
}
