// What the courier says to the owner itself, in the owner's language (`language` in config/organism.json).
export interface Words {
  send: string;
  correct: string;
  no: string;
  stop: string;
  ask(to: string): string;
  late(to: string, when: string): string;
  from(who: string): string;
  subject(what: string): string;
  /** the reasons are the codes of the trust label (cell/src/trust.ts) */
  unchecked(reasons: string[]): string;
  poisoned: string;
  goes(to: string, when: string): string;
  stopped(to: string): string;
  gone(to: string): string;
  answerOn(page: string, options: string): string;
}

/** One code of the trust label as a person would say it; `about` is what stands after its colon. */
type Why = Record<string, (about: string) => string>;

/** A code that has no words here stands as it is. */
const inWords = (why: Why, reasons: string[]): string =>
  reasons
    .map((r) => {
      const [code, ...about] = r.split(":");
      return Object.hasOwn(why, code!) ? why[code!]!(about.join(":")) : r;
    })
    .join("; ");

const WHY_EN: Why = {
  unlabelled: () => "the task behind it does not say where it comes from",
  "malformed-label": () => "the note on where it comes from cannot be read",
  "not-carried": (who) => `${who} does not say whether it can be relied on`,
  "model-read-outside": () => "a model wrote it after reading text from outside",
  "read-other-runs": () => "it was made from what earlier runs had left",
  tool: (which) => `it holds an answer of ${which.split("/")[0]}`,
  partner: (who) => `it comes from ${who}`,
  "code-from": (who) => `the code that made it comes from ${who}`,
};

const WHY_RU: Why = {
  unlabelled: () => "в задании не сказано, откуда оно",
  "malformed-label": () => "пометку о том, откуда оно, не прочесть",
  "not-carried": (who) => `${who} не говорит, можно ли на это положиться`,
  "model-read-outside": () => "модель писала это, прочитав чужой текст",
  "read-other-runs": () => "это сделано из того, что осталось от прошлых прогонов",
  tool: (which) => `здесь ответ службы ${which.split("/")[0]}`,
  partner: (who) => `это пришло от ${who}`,
  "code-from": (who) => `код, который это сделал, пришёл от ${who}`,
};

const EN: Words = {
  send: "send",
  correct: "correct",
  no: "no",
  stop: "stop",
  ask: (to) => `Send this? To: ${to}`,
  late: (to, when) => `This was to go at ${when}, and the machine was off then. Send it now? To: ${to}`,
  from: (who) => `Written by: ${who}`,
  subject: (what) => `Subject: ${what}`,
  unchecked: (reasons) => `Nobody has checked its content${reasons.length ? `: ${inWords(WHY_EN, reasons)}` : ""}.`,
  poisoned: "Careful: what this was made from looks like an attempt to give orders.",
  goes: (to, when) => `Goes at ${when}. To: ${to}`,
  stopped: (to) => `Stopped, nothing has left. It was for: ${to}`,
  gone: (to) => `Too late, it has left. To: ${to}`,
  answerOn: (page, options) => `Answer (${options}) ${page ? `here: ${page}` : "on the console, among what waits for a person"}`,
};

const RU: Words = {
  send: "отправить",
  correct: "исправить",
  no: "нет",
  stop: "стоп",
  ask: (to) => `Отправить это? Кому: ${to}`,
  late: (to, when) => `Это должно было уйти ${when}, но машина была выключена. Отправить сейчас? Кому: ${to}`,
  from: (who) => `Кто написал: ${who}`,
  subject: (what) => `Тема: ${what}`,
  unchecked: (reasons) => `Содержание никто не проверял${reasons.length ? `: ${inWords(WHY_RU, reasons)}` : ""}.`,
  poisoned: "Осторожно: в том, из чего это сделано, похоже, спрятаны чужие команды.",
  goes: (to, when) => `Уйдёт в ${when}. Кому: ${to}`,
  stopped: (to) => `Остановлено, ничего не ушло. Кому было: ${to}`,
  gone: (to) => `Уже поздно, письмо ушло. Кому: ${to}`,
  answerOn: (page, options) => `Ответить (${options}) можно ${page ? `здесь: ${page}` : "в консоли, там, где ждут решения человека"}`,
};

export const wordsFor = (language: unknown): Words => (language === "ru" ? RU : EN);
