// The question as it goes to the place where the owner is asked (config `askAt`, a name of the courier's address book):
// everything a person needs to answer, and a button for each option.
//
// A button carries a code, not the choice: the id of a decision is long and may say what it is about, and a messenger
// allows 64 bytes. The code finds its decision here, and an answer to somebody else's question finds nothing.
import { createHash } from "node:crypto";

const WORDS = {
  en: {
    first: (d) => d.title,
    remind: (d) => `Still waiting for you: ${d.title}`,
    due: (d) => `The time to answer is over: ${d.title}`,
    until: (when) => `I wait until ${when}. Silence allows nothing.`,
    after: "Nothing was done. You can still answer.",
    already: (d, what) => `This was decided before: ${what} (${d.decidedBy}). ${d.title}`,
  },
  ru: {
    first: (d) => d.title,
    remind: (d) => `Всё ещё жду ответа: ${d.title}`,
    due: (d) => `Срок ответа вышел: ${d.title}`,
    until: (when) => `Жду до ${when}. Молчание ничего не разрешает.`,
    after: "Ничего не сделано. Ответить ещё можно.",
    already: (d, what) => `Это уже решено: ${what} (${d.decidedBy}). ${d.title}`,
  },
};

const wordsFor = (cfg) => WORDS[cfg.language === "ru" ? "ru" : "en"];
const labelOf = (d, option) => d.labels?.[option] ?? option;

export const codeOf = (d, option) => `${createHash("sha256").update(d.id).digest("hex").slice(0, 12)}:${d.options.indexOf(option)}`;

/** The decision and the option that a code stands for; undefined when it is somebody else's. */
export function meant(store, code) {
  for (const d of store) {
    const chose = d.options.find((o) => codeOf(d, o) === code);
    if (chose !== undefined) return { d, chose };
  }
  return undefined;
}

const clock = (iso, timeZone) =>
  new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "short", timeZone: timeZone ?? "UTC" }).format(Date.parse(iso));

/** @param {"first" | "remind" | "due"} why */
export function question(d, why, cfg) {
  const w = wordsFor(cfg);
  const text = [w[why](d), ...(d.detail ? ["", d.detail] : []), "", why === "due" ? w.after : w.until(clock(d.dueAt, cfg.timezone))].join("\n");
  return {
    to: cfg.askAt,
    text,
    buttons: d.options.map((o) => ({ text: labelOf(d, o), code: codeOf(d, o) })),
    ...(d.wordsFor ? { words_for: codeOf(d, d.wordsFor) } : {}),
  };
}

/** Said when somebody presses a button under an older copy of a question that is settled. */
export const already = (d, cfg) => ({ to: cfg.askAt, text: wordsFor(cfg).already(d, labelOf(d, d.chose)) });
