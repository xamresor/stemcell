// What this worker says to the owner, in the owner's language (`language` in config/organism.json).
export interface Words {
  on: string;
  trying: string;
  off: string;
  title(at: string): string;
  window(matched: number, judged: number, unsure: number): string;
  exam(agreed: number, of: number): string;
  price(usd: string, every: number): string;
  free(every: number): string;
  chance(percent: string): string;
  single(words: string): string;
  given(machine: string): string;
  draft: string;
}

const EN: Words = {
  on: "let it answer",
  trying: "go on learning",
  off: "never",
  title: (at) => `May code answer instead of the model? ${at}`,
  window: (matched, judged, unsure) => `The code has given the model's answer ${matched} time(s) out of ${judged}.${unsure ? ` ${unsure} time(s) it was not sure, and there the model would still be asked.` : ""}`,
  exam: (agreed, of) => `At its exam, on answers that its writer had not seen: ${agreed} of ${of}.`,
  price: (usd, every) => `One answer of the model costs $${usd} here. It would go on checking one answer in ${every}.`,
  free: (every) => `The model would go on checking one answer in ${every}.`,
  chance: (percent) => `So far, count on up to ${percent} wrong answers.`,
  single: (words) => `These words of the code stand in one single letter, and like a name or a number: ${words}. Is each of them a rule, or somebody's?`,
  given: (machine) => `This code was written on another machine, ${machine}. Read it to the end: whatever your own letters have not proved yet goes to the model first, and its answers stay labelled as somebody else's.`,
  draft: "It is the draft that came with the worker.",
};

const RU: Words = {
  on: "пусть отвечает",
  trying: "пусть ещё учится",
  off: "никогда",
  title: (at) => `Может ли код отвечать вместо модели? ${at}`,
  window: (matched, judged, unsure) => `Код дал тот же ответ, что и модель: ${matched} из ${judged}.${unsure ? ` Не был уверен: ${unsure}, там по-прежнему спросили бы модель.` : ""}`,
  exam: (agreed, of) => `На экзамене, по ответам, которых его автор не видел: ${agreed} из ${of}.`,
  price: (usd, every) => `Один ответ модели стоит здесь $${usd}. Каждый ${every}-й ответ кода она проверит и дальше.`,
  free: (every) => `Каждый ${every}-й ответ кода модель проверит и дальше.`,
  chance: (percent) => `Пока стоит рассчитывать на неверные ответы: до ${percent}.`,
  single: (words) => `Эти слова кода стоят в одном-единственном письме, и написаны как имя или номер: ${words}. Это правило или чьё-то имя?`,
  given: (machine) => `Этот код написан на другой машине, ${machine}. Прочти его до конца: всё, чего твои письма ещё не доказали, сначала идёт к модели, а его ответы остаются с пометкой «чужое».`,
  draft: "Это черновик, который пришёл вместе с работником.",
};

export const wordsFor = (language: unknown): Words => (language === "ru" ? RU : EN);
