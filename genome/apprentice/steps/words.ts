// What this worker says to the owner, in the owner's language (`language` in config/organism.json).
import type { Miss, Proof } from "./proof.js";

interface Words {
  on: string;
  watch: string;
  never: string;
  places: Record<string, string>;
  folder(name: string): string;
  title(kind: string, to: string): string;
  habit(letters: number, perMonth: number, to: string, readFirst: boolean): string;
  proof(right: number, guessed: number): string;
  misses(list: string): string;
  now(n: number, titles: string): string;
  promise(readFirst: boolean): string;
  again: string;
  lost: string;
  first(settled: number, guessed: number, right: number, habits: number): string;
  stopped(kind: string, to: string, wrong: string): string;
}

const EN: Words = {
  on: "do it",
  watch: "go on watching",
  never: "never",
  places: { trash: "to the trash", junk: "to spam", archive: "to the archive", inbox: "back to the inbox", left: "left lying", answered: "answered" },
  folder: (name) => `to "${name}"`,
  title: (kind, to) => `May I put these away? ${kind} → ${to}`,
  habit: (letters, perMonth, to, readFirst) => `${letters} of them came in a year, ${perMonth} a month now. ${readFirst ? `You read them, and then they go ${to}.` : `They go ${to}, unread.`}`,
  proof: (right, guessed) => `Checked on the past ones, each time first the guess and then your answer: ${right} of ${guessed} the same.`,
  misses: (list) => `It would have been wrong here: ${list}.`,
  now: (n, titles) => `There are ${n} in the inbox now: ${titles}.`,
  promise: (readFirst) => `With "do it" they go there by themselves${readFirst ? " after you have read them" : ""}. One in twenty stays, to see what you do with it. Put two of them back, and this stops.`,
  again: "You said to wait, and more of them have come since then.",
  lost: "This was allowed once, and then two were wrong. It has been foretold right often enough since then.",
  first: (settled, guessed, right, habits) =>
    `I have looked through ${settled} letters and what you did with them. ${guessed ? `${guessed} of them could have been put away for you, and ${right} times it would have been the way you did it.` : "There is no habit in them yet that could be taken over."}${habits ? ` Habits to ask you about now: ${habits}.` : ""} I go on watching.`,
  stopped: (kind, to, wrong) => `${kind} is yours again: these letters do not go ${to} by themselves any more. Two of the last ones were wrong: ${wrong}.`,
};

const RU: Words = {
  on: "да, убирай",
  watch: "пока смотри",
  never: "никогда",
  places: { trash: "в корзину", junk: "в спам", archive: "в архив", inbox: "обратно во входящие", left: "оставлено лежать", answered: "отвечено" },
  folder: (name) => `в папку «${name}»`,
  title: (kind, to) => `Убирать за тебя? ${kind} → ${to}`,
  habit: (letters, perMonth, to, readFirst) => `Таких писем за год: ${letters}, сейчас в месяц: ${perMonth}. ${readFirst ? `Ты их читаешь, и потом они уходят ${to}.` : `Они уходят ${to} непрочитанными.`}`,
  proof: (right, guessed) => `Проверено на прошлых письмах, каждый раз сначала догадка, потом твой ответ: совпало ${right} из ${guessed}.`,
  misses: (list) => `Ошибка была бы тут: ${list}.`,
  now: (n, titles) => `Сейчас во входящих таких ${n}: ${titles}.`,
  promise: (readFirst) => `Ответишь «да», и они будут уходить туда сами${readFirst ? ", когда ты их прочтёшь" : ""}. Одно из двадцати останется лежать, чтобы увидеть, что ты с ним сделаешь. Вернёшь два письма назад, и это прекратится.`,
  again: "В прошлый раз ответ был «пока смотри», и с тех пор пришли новые.",
  lost: "Это уже было разрешено, и потом вышло две ошибки. С тех пор догадка снова верна достаточно долго.",
  first: (settled, guessed, right, habits) =>
    `Просмотрено писем: ${settled}, и видно, что с ними стало. ${guessed ? `Из них можно было убрать за тебя: ${guessed}, и так же, как убираешь ты: ${right}.` : "Привычки, которую можно взять на себя, в них пока нет."}${habits ? ` Привычек, о которых есть вопрос: ${habits}.` : ""} Дальше просто смотрю.`,
  stopped: (kind, to, wrong) => `${kind}: эти письма снова твои, сами они ${to} больше не уходят. Из последних два раза вышло не так, как хочешь ты: ${wrong}.`,
};

const wordsFor = (language: unknown): Words => (language === "ru" ? RU : EN);

export const placeIn = (language: unknown, act: string): string => {
  const w = wordsFor(language);
  return w.places[act] ?? w.folder(act.replace(/^folder:/, ""));
};

const listed = (language: unknown, misses: Miss[]): string => misses.map((m) => `"${m.title}" (${placeIn(language, m.did)})`).join(", ");

/** The question about one habit: what it is, how it was checked, where it would have been wrong, and what a yes means. */
export function question(p: Proof, language: unknown, before?: "again" | "lost"): { title: string; detail: string; labels: Record<"on" | "watch" | "never", string> } {
  const w = wordsFor(language);
  const to = placeIn(language, p.act);
  const titles = p.open.slice(-3).map((t) => `"${t.title}"`).join(", ") + (p.open.length > 3 ? "…" : "");
  const detail = [
    ...(before ? [w[before]] : []),
    w.habit(p.letters, Math.round(p.perMonth), to, p.readFirst),
    w.proof(p.right, p.guessed),
    ...(p.misses.length ? [w.misses(listed(language, p.misses))] : []),
    w.now(p.open.length, titles),
    "",
    w.promise(p.readFirst),
  ].join("\n");
  return { title: w.title(p.kind, to), detail, labels: { on: w.on, watch: w.watch, never: w.never } };
}

export const first = (past: { settled: number; guessed: number; right: number }, habits: number, language: unknown): string => wordsFor(language).first(past.settled, past.guessed, past.right, habits);

export const stopped = (kind: string, act: string, misses: Miss[], language: unknown): string => wordsFor(language).stopped(kind, placeIn(language, act), listed(language, misses));
