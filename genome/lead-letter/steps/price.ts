// The price of a bid — estimated by the model, decided by code.
//
// Why the split (2026-11-03): the letter used to carry its own price, and the model picked one. For a
// fitness-club app with payments, gate access and an admin panel it offered «a first step for 150 EUR», and
// the desk would have put 150 € in the bid's price field — the number a client reads before the letter. So
// the model now says only what the MARKET would ask for the whole listing, with its reasoning, and this file
// turns that into the offer: the market minus `undercut` (the owner's rule: 10% under), rounded the way a
// person writes a price. A bounded small job gets one price; a product or an unclear scope gets a range,
// which GetaPro takes as «Nepieciešams vairāk informācijas» with «Cenu diapazons».

export interface Market {
  kind: "fixed" | "range";
  marketFrom: number;
  marketTo: number;
  basis: string;
}

export interface Offer {
  kind: "fixed" | "range";
  /** the fixed price, or the lower end of the range */
  cost: number;
  /** the upper end, for a range only */
  costTo?: number;
  marketFrom: number;
  marketTo: number;
  /** the share taken off the market, as given — so whoever shows the price can say how it was reached */
  undercut: number;
  basis: string;
}

const MAX = 99999; // the form's own limit

/** a price the way a person writes one: 135 → 135, 1 234 → 1 250, 23 456 → 23 500 */
export function roundPrice(n: number): number {
  const step = n < 200 ? 5 : n < 1000 ? 10 : n < 5000 ? 50 : n < 20000 ? 250 : 500;
  return Math.max(step, Math.round(n / step) * step);
}

export function parseMarket(raw: unknown): { market: Market | null; problem?: string } {
  if (raw === undefined || raw === null) return { market: null, problem: "no price estimate" };
  const o = raw as Record<string, unknown>;
  const kind = String(o["kind"] ?? "").trim().toLowerCase();
  const from = Number(o["marketFrom"]);
  const to = Number(o["marketTo"]);
  const basis = String(o["basis"] ?? "").trim();
  if (kind !== "fixed" && kind !== "range") return { market: null, problem: `price kind is "${kind}", neither fixed nor range` };
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) return { market: null, problem: `market ${o["marketFrom"]}–${o["marketTo"]} is not a sane range` };
  if (basis.length < 8) return { market: null, problem: "a price estimate without its basis" };
  return { market: { kind, marketFrom: from, marketTo: to, basis } };
}

export function offerOf(m: Market, undercut = 0.1): Offer {
  const k = 1 - Math.min(Math.max(undercut, 0), 0.5);
  if (m.kind === "fixed") {
    const cost = Math.min(MAX, roundPrice(((m.marketFrom + m.marketTo) / 2) * k));
    return { kind: "fixed", cost, marketFrom: m.marketFrom, marketTo: m.marketTo, undercut: 1 - k, basis: m.basis };
  }
  const cost = Math.min(MAX, roundPrice(m.marketFrom * k));
  const costTo = Math.min(MAX, Math.max(cost, roundPrice(m.marketTo * k)));
  return { kind: "range", cost, costTo, marketFrom: m.marketFrom, marketTo: m.marketTo, undercut: 1 - k, basis: m.basis };
}

/** sums of money in a letter that are not an hourly rate — the price lives in the bid's field, not in the text */
export function sumsIn(letter: string): number[] {
  const out: number[] = [];
  for (const m of letter.matchAll(/(\d[\d\s.,]{0,8}\d|\d)\s*(?:EUR|€|eiro|евро)(?!\s*(?:\/|per|stundā|в час|an hour|hour|h\b))/gi)) {
    out.push(Number(m[1]!.replace(/[\s.,]/g, "")));
  }
  return out;
}
