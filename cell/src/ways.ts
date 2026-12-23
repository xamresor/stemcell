// On which ways through its code a learned function may answer alone.
//
// WHY (2026-12-23). Code that gives fifty answers right has proved the parts of it that these fifty went through, and no
// others. Beside them may lie a rule for a case that has never come, or a trap: a paper on skills that machines share found
// the poisoned ones as good as the clean ones on every ordinary case (arXiv 2612.26296). An exam sees neither.
//
// So the jail tells which parts of the code a question went through (pure.ts), and each part has a score of its own. It may
// answer when it has been right at least once, and in four of five (`policy.codability.wayAt`). Anything else is a case for
// the model, and its answer counts for the way: one mistake is made good by four right answers. What every answer goes
// through tells nothing of the one or the other, so a mistake on one way does not close the next one.
//
// MEASURED on the answers of a live bot, 50 to learn from and 31 later ones: a draft that was wrong in 12 of the 31 was
// wrong in none of them any more, and answered 10 instead of 19; code that had made no mistake answered as often as before.
//
// WHAT IT CANNOT SEE is a trap without a way of its own: one more word in a table. In code of somebody else (skill.ts) the
// words therefore count like the ways, and the first letter with such a word goes to the model. Whoever builds the word out
// of pieces gets past that as well. What is left then is the reader, and the one run in twenty that the model checks.
import { loadJson, saveJson } from "@stem-cell/medium";

/** The way of one answer: the parts of the source that ran (from, to, from, to …), and the words of it that stood in the question. */
export interface Way {
  ran: number[];
  words?: string[];
}

type Count = [right: number, wrong: number];

export interface Score {
  /** all the answers that were counted */
  all: Count;
  /** the source from its beginning, in pieces that share a score */
  ways: [length: number, ...Count][];
  words?: Record<string, Count>;
}

/** The words in the texts, the patterns and the numbers of a source, in small letters. */
export function wordsIn(source: string, shortest: number): string[] {
  const texts = [...source.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|\/((?:[^/\\\n]|\\.)+)\/[a-z]*/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
  const words = [...texts.flatMap((t) => t.split(/[|()[\]{}^$?*+\\,;:<>=\s]+/)), ...(source.match(/\b\d+\b/g) ?? [])];
  return [...new Set(words.filter((w) => w.length >= shortest).map((w) => w.toLowerCase()))].sort();
}

/** Small letters without their marks: code that reads Latvian or French often takes them off first, and then knows "berzins" only. */
export const plain = (text: string): string => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");

/** `theirs`: the code is somebody else's, so its words are looked for in the question as well. */
export function wayOf(ran: number[], theirs?: { source: string; question: unknown }): Way {
  if (!theirs) return { ran };
  const text = plain(JSON.stringify(theirs.question));
  return { ran, words: wordsIn(theirs.source, 3).filter((w) => text.includes(plain(w))) };
}

const proved = ([right, wrong]: Count, wayAt: number): boolean => right > 0 && right / (right + wrong) >= wayAt - 1e-9;

export class Ways {
  private readonly right: Int32Array;
  private readonly wrong: Int32Array;
  private readonly words = new Map<string, Count>();
  private readonly all: Count;

  constructor(
    private readonly source: string,
    score: Score = { all: [0, 0], ways: [] },
  ) {
    this.all = [...score.all];
    this.right = new Int32Array(source.length);
    this.wrong = new Int32Array(source.length);
    let at = 0;
    for (const [length, right, wrong] of score.ways) {
      this.right.fill(right, at, at + length);
      this.wrong.fill(wrong, at, at + length);
      at += length;
    }
    for (const [w, count] of Object.entries(score.words ?? {})) this.words.set(w, [...count]);
  }

  /** The model was asked the same: was the code right? `times: -1` takes it back. */
  add(way: Way, right: boolean, times = 1): void {
    const count = right ? this.right : this.wrong;
    this.all[right ? 0 : 1] += times;
    for (let i = 0; i + 1 < way.ran.length; i += 2) for (let at = way.ran[i]!; at < way.ran[i + 1]!; at++) count[at]! += times;
    for (const w of way.words ?? []) {
      const had = this.words.get(w) ?? [0, 0];
      had[right ? 0 : 1] += times;
      this.words.set(w, had);
    }
  }

  /** Why the code may not answer alone on this way, without a word of the question; undefined = it may. */
  open(way: Way, wayAt: number): string | undefined {
    if (!way.ran.length) return "which way its code goes cannot be seen";
    let own = false;
    for (let i = 0; i + 1 < way.ran.length; i += 2) {
      for (let at = way.ran[i]!; at < way.ran[i + 1]!; at++) {
        if (this.saysNothing(at)) continue;
        own = true;
        if (!proved([this.right[at]!, this.wrong[at]!], wayAt)) return `line ${this.lineOf(at)} of its code has not proved itself yet`;
      }
    }
    if (!own && !proved(this.all, wayAt)) return "its code has not proved itself yet";
    if (way.words?.some((w) => !proved(this.words.get(w) ?? [0, 0], wayAt))) return "its code knows a word of this question that has not proved itself yet";
    return undefined;
  }

  /** The lines that would send a question to the model, counted from 1. */
  openLines(wayAt: number): number[] {
    const lines = new Set<number>();
    let line = 1;
    for (let at = 0; at < this.source.length; at++) {
      if (this.source[at] === "\n") line++;
      else if (!this.saysNothing(at) && !proved([this.right[at]!, this.wrong[at]!], wayAt)) lines.add(line);
    }
    return [...lines];
  }

  score(): Score {
    const ways: Score["ways"] = [];
    for (let at = 0; at < this.source.length; at++) {
      const last = ways.at(-1);
      if (last && last[1] === this.right[at] && last[2] === this.wrong[at]) last[0]++;
      else ways.push([1, this.right[at]!, this.wrong[at]!]);
    }
    return { all: this.all, ways, ...(this.words.size ? { words: Object.fromEntries(this.words) } : {}) };
  }

  /** Every answer went through here, or it is a bracket or a space between two parts, which belongs to neither. */
  private saysNothing(at: number): boolean {
    return this.right[at]! + this.wrong[at]! === this.all[0] + this.all[1] || !/\w/.test(this.source[at]!);
  }

  private lineOf(at: number): number {
    return this.source.slice(0, at).split("\n").length;
  }
}

interface Saved extends Score {
  version: number;
  question: string;
  /** since when this version is asked this question, where that is not since it was written */
  since?: string;
}

/** What is written down about a version, for whoever only wants to look. */
export function savedWays(file: string, version: number, source: string): Ways | undefined {
  const had = loadJson<Saved | undefined>(file, undefined);
  return had?.version === version ? new Ways(source, had) : undefined;
}

/** What a version was asked last, and since when, where that is not since it was written. An answer to another question speaks neither for it nor against it. */
export function savedQuestion(file: string, version: number): { question: string; since?: string } | undefined {
  const had = loadJson<Saved | undefined>(file, undefined);
  return had?.version === version ? { question: had.question, ...(had.since !== undefined ? { since: had.since } : {}) } : undefined;
}

export interface ProofOptions {
  file: string;
  version: number;
  /** the time now */
  at: string;
  /** stands for what the model is asked (`fingerprint` in learned.ts): answers to another question prove nothing */
  question: string;
  source: string;
  /** what the code does with the answers that were kept before it came */
  kept: () => Promise<{ way: Way; right: boolean }[]>;
}

/** The score of the version in use. It lies in the worker's own folder, beside the answers that it comes from. */
export class Proof {
  constructor(private readonly o: ProofOptions) {}

  async ways(): Promise<Ways> {
    const had = this.read();
    const mine = this.mine(had);
    if (mine) return new Ways(this.o.source, mine);
    const ways = new Ways(this.o.source);
    // the answers that were kept are answers to the question of that day: they speak for new code, and not after a change
    const isNew = had?.version !== this.o.version;
    if (isNew) for (const k of await this.o.kept()) ways.add(k.way, k.right);
    this.save(ways, isNew ? undefined : this.o.at);
    return ways;
  }

  add(way: Way, right: boolean): void {
    const mine = this.mine(this.read());
    const ways = new Ways(this.o.source, mine);
    ways.add(way, right);
    this.save(ways, mine ? mine.since : this.o.at);
  }

  private read(): Saved | undefined {
    return loadJson<Saved | undefined>(this.o.file, undefined);
  }

  private mine(had: Saved | undefined): Saved | undefined {
    return had?.version === this.o.version && had.question === this.o.question ? had : undefined;
  }

  private save(ways: Ways, since: string | undefined): void {
    saveJson(this.o.file, { version: this.o.version, question: this.o.question, ...(since !== undefined ? { since } : {}), ...ways.score() } satisfies Saved);
  }
}
