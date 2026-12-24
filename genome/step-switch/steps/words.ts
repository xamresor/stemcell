// What this worker says to the owner, in the owner's language (`language` in config/organism.json).
export interface Words {
  on: string;
  trying: string;
  off: string;
  title(at: string): string;
  window(matched: number, judged: number, goal: number, lost: number, fromExam: number, unsure: number): string;
  exam(agreed: number, of: number): string;
  price(usd: string): string;
  nothing: string;
  /** one answer in `first`, until there are `enough` of them, and then one in `later`; 0 = none */
  checks(first: number, enough: number, later: number): string;
  chance(percent: string): string;
  single(words: string): string;
  given(machine: string): string;
  /** how to have no such question again */
  own(command: string): string;
  draft: string;
}

const EN: Words = {
  on: "let it answer",
  trying: "go on learning",
  off: "never",
  title: (at) => `May code answer instead of the model? ${at}`,
  window: (matched, judged, goal, lost, fromExam, unsure) => `The code has given the model's answer ${matched} time(s) out of ${judged}, and the goal is ${goal}%.${lost ? ` ${lost} of the others must not get lost.` : ""}${fromExam ? ` ${fromExam} of these answers are from its exam.` : ""}${unsure ? ` ${unsure} time(s) it was not sure, and there the model would still be asked.` : ""}`,
  exam: (agreed, of) => `At its exam, on answers that its writer had not seen: ${agreed} of ${of}.`,
  price: (usd) => `One answer of the model costs $${usd} here.`,
  nothing: "The model costs nothing here.",
  checks: (first, enough, later) => {
    if (later === 0) return "It would not check the code any more.";
    return first === later ? `It would go on checking one answer of the code in ${later}.` : `It would check one answer of the code in ${first} until there are ${enough} checks, and one in ${later} after that.`;
  },
  chance: (percent) => `So far, count on up to ${percent} wrong answers.`,
  single: (words) => `These words of the code stand in one single letter, and like a name or a number: ${words}. Is each of them a rule, or somebody's?`,
  given: (machine) => `This code was written on another machine, ${machine}. Read it to the end: whatever your own letters have not proved yet goes to the model first, and its answers stay labelled as somebody else's.`,
  own: (command) => `To have the code of this worker begin by itself as soon as it has reached the goal: ${command}`,
  draft: "It is the draft that came with the worker.",
};

const RU: Words = {
  on: "пусть отвечает",
  trying: "пусть ещё учится",
  off: "никогда",
  title: (at) => `Может ли код отвечать вместо модели? ${at}`,
  window: (matched, judged, goal, lost, fromExam, unsure) => `Код дал тот же ответ, что и модель: ${matched} из ${judged}, цель ${goal}%.${lost ? ` Потеряно из того, что терять нельзя: ${lost}.` : ""}${fromExam ? ` Ответов с экзамена среди них: ${fromExam}.` : ""}${unsure ? ` Не был уверен: ${unsure}, там по-прежнему спросили бы модель.` : ""}`,
  exam: (agreed, of) => `На экзамене, по ответам, которых его автор не видел: ${agreed} из ${of}.`,
  price: (usd) => `Один ответ модели стоит здесь $${usd}.`,
  nothing: "Модель здесь ничего не стоит.",
  checks: (first, enough, later) => {
    if (later === 0) return "Проверять код она больше не будет.";
    return first === later ? `Она проверит и дальше каждый ${later}-й ответ кода.` : `Она проверит каждый ${first}-й ответ кода, пока не наберёт ${enough}, а потом каждый ${later}-й.`;
  },
  chance: (percent) => `Пока стоит рассчитывать на неверные ответы: до ${percent}.`,
  single: (words) => `Эти слова кода стоят в одном-единственном письме, и написаны как имя или номер: ${words}. Это правило или чьё-то имя?`,
  given: (machine) => `Этот код написан на другой машине, ${machine}. Прочти его до конца: всё, чего твои письма ещё не доказали, сначала идёт к модели, а его ответы остаются с пометкой «чужое».`,
  own: (command) => `Чтобы код этого работника включался сам, как только взята цель: ${command}`,
  draft: "Это черновик, который пришёл вместе с работником.",
};

export const wordsFor = (language: unknown): Words => (language === "ru" ? RU : EN);
