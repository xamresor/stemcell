// The report in the owner's language (`language` in config/organism.json). Every line begins with what it is about and
// ends with a number or a name, so that it can be read on a telephone while walking.
import type { ReportView, TotalSpend } from "@stem-cell/cell";
import type { Question } from "./remember.js";

interface Words {
  title(from: string, to: string): string;
  needsYou: string;
  needsNothing: string;
  open(n: number, since: string, title: string): string;
  missed(n: number): string;
  stands(cell: string, since: string, times: number, note: string): string;
  handed(cell: string, times: number, note: string): string;
  dead(list: string): string;
  waiting(list: string): string;
  done: string;
  left(list: string, allowed: number): string;
  gave(list: string): string;
  ran(runs: number): string;
  gaveNothing(runs: number): string;
  nobodyWorked: string;
  stood(cell: string, since: string, until: string): string;
  nowCode(at: string, version: number, right: number, of: number): string;
  /** nobody tries any more to write better code for this step; `gives`: how much of it code can do, in percent */
  noFurther(at: string, tries: number, gives: number | undefined): string;
  money: string;
  spent(usd: string, asked: number, by: string): string;
  onPlan(asked: number): string;
  unknown(usd: string): string;
  remains(left: string, limit: string): string;
  saved(answers: number, usd: string | undefined): string;
  copied(day: string): string;
  noCopy: string;
}

const EN: Words = {
  title: (from, to) => `Report, ${from} to ${to}`,
  needsYou: "Needs you",
  needsNothing: "Nothing needs you: nothing stands still, and nobody waits.",
  open: (n, since, title) => `questions that wait: ${n}, the oldest since ${since}${title ? `: "${title}"` : ""}`,
  missed: (n) => `questions that nobody answered in time: ${n}`,
  stands: (cell, since, times, note) => `${cell} stands since ${since} (${times} times)${note}`,
  handed: (cell, times, note) => `${cell} left to you: ${times}${note}`,
  dead: (list) => `messages given up after every try: ${list}`,
  waiting: (list) => `wait for money or for the model: ${list}`,
  done: "Done",
  left: (list, allowed) => `done outside this machine: ${list}${allowed ? `; you had said yes to ${allowed}` : ""}`,
  gave: (list) => `results: ${list}`,
  ran: (runs) => `runs: ${runs}`,
  gaveNothing: (runs) => `the workers looked ${runs} times and found nothing to do`,
  nobodyWorked: "Nobody worked: not a single run.",
  stood: (cell, since, until) => `${cell} works again. It stood from ${since} to ${until}`,
  nowCode: (at, version, right, of) => `${at}: code answers now instead of the model, version ${version}, right in ${right} of ${of}`,
  noFurther: (at, tries, gives) => (gives === undefined ? `${at}: this step does not become code, tries in a row without gain: ${tries}` : `${at}: its code gets no further, tries in a row without gain: ${tries}. It gives ${gives}% of the model's answers, and the rest stays with the model`),
  money: "Money",
  spent: (usd, asked, by) => `spent: ${usd}, questions to models: ${asked}${by}`,
  onPlan: (asked) => `questions to models: ${asked}, on the subscription`,
  unknown: (usd) => `the price of some calls is not known, counted for them: ${usd}`,
  remains: (left, limit) => `left: ${left} of ${limit}`,
  saved: (answers, usd) => `saved${usd ? ` about ${usd}` : ""}: code answered ${answers} times instead of the model`,
  copied: (day) => `The last copy of this machine is of ${day}.`,
  noCopy: "There is no copy of this machine: if its disk dies, all of this is gone. To make one: stem-cell copy <folder>",
};

const RU: Words = {
  title: (from, to) => `Отчёт: ${from} — ${to}`,
  needsYou: "Нужна твоя рука",
  needsNothing: "Твоя рука не нужна: ничего не стоит, и никто не ждёт.",
  open: (n, since, title) => `ждут ответа: ${n}, дольше всех с ${since}${title ? `: «${title}»` : ""}`,
  missed: (n) => `остались без ответа, срок вышел: ${n}`,
  stands: (cell, since, times, note) => `${cell} стоит с ${since}, попыток: ${times}${note}`,
  handed: (cell, times, note) => `${cell} отдал тебе: ${times}${note}`,
  dead: (list) => `брошены после всех попыток: ${list}`,
  waiting: (list) => `ждут денег или модели: ${list}`,
  done: "Сделано",
  left: (list, allowed) => `сделано снаружи: ${list}${allowed ? `; ты разрешил сам: ${allowed}` : ""}`,
  gave: (list) => `результаты: ${list}`,
  ran: (runs) => `запусков: ${runs}`,
  gaveNothing: (runs) => `работники смотрели ${runs} раз, дел не нашлось`,
  nobodyWorked: "Никто не работал: ни одного запуска.",
  stood: (cell, since, until) => `${cell} снова работает, стоял с ${since} по ${until}`,
  nowCode: (at, version, right, of) => `${at}: вместо модели теперь отвечает код, версия ${version}, верно ${right} из ${of}`,
  noFurther: (at, tries, gives) => (gives === undefined ? `${at}: кодом этот шаг не становится, попыток подряд без пользы: ${tries}` : `${at}: дальше код не идёт, попыток подряд без пользы: ${tries}. Он даёт ${gives}% ответов модели, остальное за ней`),
  money: "Деньги",
  spent: (usd, asked, by) => `потрачено: ${usd}, вопросов к моделям: ${asked}${by}`,
  onPlan: (asked) => `вопросов к моделям: ${asked}, по подписке`,
  unknown: (usd) => `у части вызовов цена неизвестна, за них учтено: ${usd}`,
  remains: (left, limit) => `осталось: ${left} из ${limit}`,
  saved: (answers, usd) => `сбережено${usd ? ` около ${usd}` : ""}: код ответил вместо модели ${answers} раз`,
  copied: (day) => `Последняя копия этой машины: ${day}.`,
  noCopy: "Копии этой машины нет: умрёт диск, и всё это пропадёт. Сделать: stem-cell copy <папка>",
};

const NOTE_CHARS = 160;
const MOST_NAMES = 6;

const usd = (n: number): string => (n > 0 && n < 0.01 ? "< $0.01" : `$${n.toFixed(2)}`);
const paid = (s: TotalSpend): number => s.costUsd + (s.countedUsd ?? 0);

/** The letter, and its subject for a mailbox. */
export function letter(view: ReportView, questions: Question[], o: { language?: unknown; timezone?: string }): { subject: string; text: string } {
  const [w, locale] = o.language === "ru" ? [RU, "ru"] : [EN, "en-GB"];
  const day = (iso: string): string => new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", timeZone: o.timezone ?? "UTC" }).format(new Date(iso));
  const why = (note = ""): string => (note ? `: ${note.length > NOTE_CHARS ? `${note.slice(0, NOTE_CHARS)}…` : note}` : "");
  const named = <T>(rows: T[], say: (r: T) => string): string => [...rows.slice(0, MOST_NAMES).map(say), ...(rows.length > MOST_NAMES ? [`+${rows.length - MOST_NAMES}`] : [])].join(", ");

  const open = questions.filter((q) => !q.missed);
  const missed = questions.filter((q) => q.missed && q.missed >= view.since);
  const waiting = view.queue.filter((q) => q.waiting);
  const dead = view.queue.filter((q) => q.dead);
  const needs = [
    ...(open.length ? [w.open(open.length, day(open[0]!.at), open[0]!.title)] : []),
    ...(missed.length ? [w.missed(missed.length)] : []),
    ...view.trouble.filter((t) => !t.until).map((t) => w.stands(t.cell, day(t.since), t.times, why(t.note))),
    ...view.handed.map((h) => w.handed(h.cell, h.times, why(h.note))),
    ...(dead.length ? [w.dead(named(dead, (q) => `${q.cell} ${q.dead}`))] : []),
    ...(waiting.length ? [w.waiting(named(waiting, (q) => `${q.cell} ${q.waiting}`))] : []),
  ];

  const gave = view.workers.filter((x) => x.gave).sort((a, b) => b.gave! - a.gave!);
  const runs = view.workers.reduce((sum, x) => sum + x.runs, 0);
  const done = [
    ...(view.deeds.length ? [w.left(named(view.deeds, (d) => `${d.what} ${d.times}`), view.deeds.reduce((sum, d) => sum + d.allowed, 0))] : []),
    ...(gave.length ? [w.gave(named(gave, (x) => `${x.cell} ${x.gave}`))] : runs ? [view.workers.some((x) => x.gave === undefined) ? w.ran(runs) : w.gaveNothing(runs)] : []),
    ...view.trouble.filter((t) => t.until).map((t) => w.stood(t.cell, day(t.since), day(t.until!))),
    ...view.code.filter((c) => c.state === "on" && !c.back && (c.stateSince ?? "") >= view.since).map((c) => w.nowCode(`${c.cell}/${c.step}`, c.version, c.checked.matched, c.checked.judged)),
    ...view.code.filter((c) => c.givenUp && c.state !== "off" && (c.tried ?? "") >= view.since).map((c) => w.noFurther(`${c.cell}/${c.step}`, c.misses!, c.now === undefined ? undefined : Math.round(c.now * 100))),
  ];

  const payers = view.workers.filter((x) => paid(x.spend) > 0);
  const answers = view.saved.reduce((sum, s) => sum + s.answers, 0);
  const saved = view.saved.reduce((sum, s) => sum + (s.usd ?? 0), 0);
  const { spentUsd, limitUsd } = view.budget;
  const money = [
    ...(paid(view.spend) ? [w.spent(usd(paid(view.spend)), view.asked, payers.length > 1 ? ` (${named(payers, (x) => `${x.cell} ${usd(paid(x.spend))}`)})` : "")] : view.asked ? [w.onPlan(view.asked)] : []),
    ...(view.spend.countedUsd ? [w.unknown(usd(view.spend.countedUsd))] : []),
    ...(spentUsd > 0 && Number.isFinite(limitUsd) ? [w.remains(usd(Math.max(0, limitUsd - spentUsd)), usd(limitUsd))] : []),
    ...(answers ? [w.saved(answers, saved ? usd(saved) : undefined)] : []),
  ];

  const part = (title: string, lines: string[]): string[] => (lines.length ? [[title, ...lines.map((l) => `· ${l}`)].join("\n")] : []);
  const subject = w.title(day(view.since), day(view.until));
  return {
    subject,
    text: [subject, ...(needs.length ? part(w.needsYou, needs) : [w.needsNothing]), ...(runs || done.length ? part(w.done, done) : [w.nobodyWorked]), ...part(w.money, money), view.copied ? w.copied(day(view.copied)) : w.noCopy].join("\n\n"),
  };
}
