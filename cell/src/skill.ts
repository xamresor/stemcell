// A skill: the code of one step, which one machine has learned from its model's answers and gives to another.
//
// The file IS the code. Above it stand a few lines of comment: for which step it is, what it did at home, and who has
// signed it. So the owner of the other machine opens it and reads what will run, and git, a mail or a page shows the same.
//
// WHAT IT PROVES. That the machine with this key gave it, and that nobody has changed it since. What the giver says about
// the exam decides nothing here: in the paper on poisoned skills (arXiv 2612.26296) the giver's own numbers were what let
// them in. Whether it is any good the taker's machine finds out on its own answers (`examineGiven` in lesson.ts), and after
// that every way and every word of it has to prove itself (ways.ts).
import { canonicalJson } from "./landing.js";
import { publicKeyOf, signText, signedBy } from "./identity.js";
import type { Marks } from "./learned.js";

export interface Skill {
  worker: string;
  step: string;
  /** stands for what the model is asked in that step (`questionOf`) */
  question: string;
  exam: Marks;
  /** how many answers it was written from */
  from: number;
  /** the model that wrote it */
  by?: string;
  at: string;
  code: string;
  /** whose it is (identity.ts) */
  key: string;
}

const KIND = "// Stem Cell skill ";
const VERSION = 1;
const FIRST = `${KIND}${VERSION}: the code of one step, learned from a model's answers. Take it with "stem-cell learned take <this file>"`;

const NAME = /^[a-z][a-z0-9-]*$/;
/** what may stand in a line about it: a terminal shows these as they are */
const LINE = /^[\x20-\x7e]{1,300}$/;
const RULES: Record<string, RegExp> = { worker: NAME, step: NAME, question: /^[0-9a-f]{1,64}$/, exam: LINE, from: /^\d{1,9}$/, by: LINE, at: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/, key: LINE, signature: LINE };

const body = (s: Skill): string => canonicalJson(s);

export function writeSkill(about: Omit<Skill, "key">, secret: string): string {
  const skill: Skill = { ...about, key: publicKeyOf(secret) };
  const { code, exam, from, ...rest } = skill;
  const lines = Object.entries({ ...rest, from: String(from), exam: canonicalJson(exam), signature: signText(secret, body(skill)) }).map(([name, value]) => {
    if (!RULES[name]!.test(value)) throw new Error(`${name}: ${JSON.stringify(value)} is not what may stand there`);
    return `// ${name}: ${value}`;
  });
  return `${[FIRST, ...lines].join("\n")}\n\n${code}`;
}

const markIn = (raw: string | undefined): Marks => {
  const m = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  const n = (k: string): number => (Number.isInteger(m[k]) && (m[k] as number) >= 0 ? (m[k] as number) : 0);
  return { agreed: n("agreed"), differed: n("differed"), unsure: n("unsure"), failed: n("failed") };
};

/** Reads the file and checks the signature. Whatever is wrong with it is said in words. */
export function readSkill(text: string): Skill {
  const all = text.replaceAll("\r\n", "\n");
  const end = all.indexOf("\n\n");
  const [first, ...lines] = all.slice(0, Math.max(0, end)).split("\n");
  if (!first?.startsWith(KIND)) throw new Error('this is no skill: its first line does not say "Stem Cell skill"');
  if (!first.startsWith(`${KIND}${VERSION}:`)) throw new Error("this is a newer kind of skill than this version of Stem Cell knows");
  const said = new Map<string, string>();
  for (const line of lines) {
    const [, name, value] = /^\/\/ ([a-z]+): (.*)$/.exec(line) ?? [];
    if (name !== undefined && RULES[name]?.test(value!) && !said.has(name)) said.set(name, value!);
    else throw new Error(`this is no skill: ${JSON.stringify(line.slice(0, 80))} is not a line about it`);
  }
  const get = (name: string): string => {
    const value = said.get(name);
    if (value === undefined) throw new Error(`this is no skill: its ${name} is missing`);
    return value;
  };
  const by = said.get("by");
  const skill: Skill = { worker: get("worker"), step: get("step"), question: get("question"), exam: markIn(get("exam")), from: Number(get("from")), ...(by !== undefined ? { by } : {}), at: get("at"), key: get("key"), code: all.slice(end + 2) };
  if (!signedBy(skill.key, body(skill), get("signature"))) throw new Error("this skill has been changed since it was signed, or the signature is not of this key");
  return skill;
}

/**
 * What a reader would not see, and rules for letters have no use for. The owner is asked to read the code before it may
 * answer, so the code has to be readable. Marks over letters (\u03xx) are left in peace: code takes them off every day.
 */
export function hiddenIn(source: string): string | undefined {
  const lines = source.split("\n");
  for (const [what, pattern] of [
    ["writes letters as numbers", /\\x[0-9a-f]{2}|\\u(?!03[0-6])\{?[0-9a-f]|from(?:Char|Point)?Code(?:Point)?\b|(?:charCode|codePoint)At\b|\b(?:atob|btoa|unescape|decodeURI\w*)\b/i],
    ["has code far out to the right", /\S[ \t]{60,}\S/],
    ["has a character that nobody sees", /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?<!\p{Extended_Pictographic})\p{Variation_Selector}/u],
  ] as const) {
    const at = lines.findIndex((l) => pattern.test(l));
    if (at >= 0) return `line ${at + 1} ${what}`;
  }
  return undefined;
}
