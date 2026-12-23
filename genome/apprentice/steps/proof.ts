// The proof: what this worker would have done in the owner's place, told before it looks at what the owner did.
import { createHash } from "node:crypto";

/** One thing on the owner's desk, or one that lay there: a letter, a file. */
export interface Thing {
  id: string;
  /** when it came */
  at: string;
  /** the kinds that it belongs to, the narrowest first */
  kinds: string[];
  title: string;
  /** "inbox" is the desk; any other place is what became of it: trash, junk, archive, folder:<name> */
  place: string;
  read?: boolean;
  answered?: boolean;
  /** the owner has marked it: hands off */
  starred?: boolean;
  /** it lies there because this worker had it put there */
  ours?: boolean;
  /** …and the owner has put it somewhere else since */
  undone?: boolean;
}

export interface Rules {
  nowMs: number;
  agreeAt: number;
  leftAfterMs: number;
}

const DESK = "inbox";
/** So many of a kind have to have been seen before anything is said about the next one. */
const LEARN_FROM = 5;
/** Habits change, and only the last ones count. */
const LAST = 20;
/** A kind is read first when more than this share of it was. */
const READ_SHARE = 0.1;

/** What the owner did with it. Undefined: nothing yet, or it was not the owner. */
export function fateOf(t: Thing, r: Rules): string | undefined {
  if (t.ours) return undefined;
  if (t.answered) return "answered";
  if (t.place !== DESK) return t.place;
  return r.nowMs - Date.parse(t.at) >= r.leftAfterMs ? "left" : undefined;
}

/** Only what can be taken back is ever done for the owner. An answer is theirs. */
export const canDo = (act: string): boolean => ["trash", "junk", "archive"].includes(act) || act.startsWith("folder:");

/** One in twenty is left on the desk, so that it is seen what the owner does with it. */
export const isSample = (id: string): boolean => createHash("sha256").update(id).digest().readUInt32BE(0) % 20 === 0;

/** What was done with the last things of every kind. */
export class Habits {
  private readonly fates = new Map<string, string[]>();
  constructor(private readonly agreeAt: number) {}

  add(t: Thing, fate: string): void {
    for (const k of t.kinds) this.fates.set(k, [...(this.fates.get(k) ?? []), fate].slice(-LAST));
  }

  /**
   * The narrowest kind that has been seen often enough decides alone. When that one has no habit, there is none here: the
   * shop whose offers are thrown away also sends a bill now and then, and the wider kind would throw that away as well.
   */
  guess(t: Pick<Thing, "kinds">): string | undefined {
    const known = t.kinds.find((k) => (this.fates.get(k)?.length ?? 0) >= LEARN_FROM);
    if (known === undefined) return undefined;
    const fates = this.fates.get(known)!;
    const count = new Map<string, number>();
    for (const f of fates) count.set(f, (count.get(f) ?? 0) + 1);
    const [act, times] = [...count].reduce((a, b) => (b[1] > a[1] ? b : a));
    return times / fates.length >= this.agreeAt - 1e-9 ? act : undefined;
  }
}

export interface Miss {
  title: string;
  /** what the owner did instead */
  did: string;
}

/** One habit, and how often it was foretold. */
export interface Proof {
  kind: string;
  act: string;
  /** all that came of this kind, and how many of them a month in the last three */
  letters: number;
  perMonth: number;
  guessed: number;
  right: number;
  /** when the letters came that it was right about */
  rightAt: string[];
  /** the last ones it was wrong about */
  misses: Miss[];
  /** the owner reads them before they go */
  readFirst: boolean;
  /** those that lie on the desk now */
  open: Thing[];
  /** the wider kinds around this one */
  within: string[];
}

export interface Past {
  /** how many things the owner has done something with, or has left lying */
  settled: number;
  /** how many of them this worker would have put away by itself, and how many of these the way the owner did */
  guessed: number;
  right: number;
  proofs: Proof[];
  habits: Habits;
}

const MONTH_MS = 30 * 24 * 3_600_000;

export function prove(things: Thing[], r: Rules): Past {
  interface Kind { guesses: { act: string; fate: string; title: string; at: string }[]; letters: Thing[]; open: Thing[]; within: Set<string> }
  const kinds = new Map<string, Kind>();
  const habits = new Habits(r.agreeAt);
  let [settled, guessed, right] = [0, 0, 0];
  for (const t of [...things].sort((a, b) => (a.at < b.at ? -1 : 1))) {
    const about = t.kinds.map((name, i) => {
      const k: Kind = kinds.get(name) ?? { guesses: [], letters: [], open: [], within: new Set() };
      for (const wide of t.kinds.slice(i + 1)) k.within.add(wide);
      kinds.set(name, k);
      return k;
    });
    const fate = fateOf(t, r);
    for (const k of about) (t.place === DESK ? k.open : k.letters).push(t);
    if (fate === undefined) continue;
    settled++;
    const act = habits.guess(t); // before the next line, and never after it
    habits.add(t, fate);
    if (act === undefined || !canDo(act)) continue;
    guessed++;
    if (act === fate) right++;
    for (const k of about) k.guesses.push({ act, fate, title: t.title, at: t.at });
  }
  const proofs = [...kinds].flatMap(([kind, k]): Proof[] => {
    const act = habits.guess({ kinds: [kind] });
    if (act === undefined || !canDo(act)) return []; // two habits under one name: each has a narrower one
    // what was guessed otherwise would not have been touched on this yes
    const guesses = k.guesses.filter((g) => g.act === act);
    const good = guesses.filter((g) => g.fate === act);
    const last = k.letters.filter((t) => t.place === act).slice(-LAST);
    const recent = [...k.letters, ...k.open].filter((t) => r.nowMs - Date.parse(t.at) < 3 * MONTH_MS);
    return [{
      kind,
      act,
      guessed: guesses.length,
      right: good.length,
      rightAt: good.map((g) => g.at),
      letters: k.letters.length + k.open.length,
      perMonth: recent.length / 3,
      misses: guesses.filter((g) => g.fate !== act).slice(-3).map((g) => ({ title: g.title, did: g.fate })),
      readFirst: last.filter((t) => t.read).length > last.length * READ_SHARE,
      open: k.open,
      within: [...k.within],
    }];
  });
  return { settled, guessed, right, proofs, habits };
}
