// What the owner is asked about a parcel, in the owner's language (`language` in config/organism.json).
export interface Words {
  give: string;
  leave: string;
  ask(partner: string, kind: string): string;
  notTaken(partner: string, kind: string): string;
  old(date: string): string;
}

const EN: Words = {
  give: "give it to the workers",
  leave: "leave it",
  ask: (partner, kind) => `${partner} sent "${kind}". May the workers take it?`,
  notTaken: (partner, kind) => `Such things from ${partner} are shown to you first. To let them through from now on: stem-cell partner takes ${partner} ${kind}`,
  old: (date) => `It was written on ${date}, so it may be out of date.`,
};

const RU: Words = {
  give: "отдать работникам",
  leave: "оставить",
  ask: (partner, kind) => `От ${partner} пришло «${kind}». Отдать работникам?`,
  notTaken: (partner, kind) => `Такое от ${partner} сначала показывают вам. Чтобы дальше проходило само: stem-cell partner takes ${partner} ${kind}`,
  old: (date) => `Написано ${date}, могло устареть.`,
};

export const wordsFor = (language: unknown): Words => (language === "ru" ? RU : EN);
