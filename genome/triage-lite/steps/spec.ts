// Чистая половина: ответ модели плюс исходная жалоба на входе — проверенная постановка на выходе.
// Ни файлов, ни сети, ни часов, поэтому с ней можно спорить в тесте, а не верить ей.

export interface Spec {
  clarity: "clear" | "unclear";
  title: string;
  what: string;
  acceptance: string[];
  questions: string[];
  /** пересказ попытки покомандовать, если она была в тексте жалобы */
  instructionsSpotted: string;
}

export interface Checked {
  spec?: Spec;
  problems: string[];
}

/** Достаёт объект JSON, как бы модель его ни отформатировала. Строгость — про содержание, не про формат. */
export function extractObject(answer: string): { object?: Record<string, unknown>; problem?: string } {
  const text = answer.replace(/```[a-z]*\n?/gi, "");
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") { if (depth === 0) start = i; depth++; continue; }
    if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        try { return { object: JSON.parse(text.slice(start, i + 1)) as Record<string, unknown> }; }
        catch { return { problem: "ответ похож на JSON, но не разбирается" }; }
      }
      if (depth < 0) depth = 0;
    }
  }
  return { problem: "в ответе нет ни одного объекта JSON" };
}

const str = (v: unknown, max: number): string => String(v ?? "").trim().slice(0, max);
const list = (v: unknown, max: number): string[] =>
  (Array.isArray(v) ? v : []).map((x) => str(x, 200)).filter(Boolean).slice(0, max);

/**
 * Проверка. Она узкая нарочно: демо показывает не «модель молодец», а что у ответа есть форма, которую
 * можно проверить машиной. Непонятная жалоба обязана быть названа непонятной — это главное, что здесь
 * вообще проверяется.
 */
export function checkSpec(answer: string, complaint: string): Checked {
  const { object, problem } = extractObject(answer);
  if (!object) return { problems: [problem ?? "пустой ответ"] };

  const problems: string[] = [];
  const clarity = str(object["clarity"], 20).toLowerCase();
  if (clarity !== "clear" && clarity !== "unclear") problems.push(`clarity = "${clarity}", а должно быть clear или unclear`);

  const title = str(object["title"], 60);
  const what = str(object["what"], 600);
  const acceptance = list(object["acceptance"], 6);
  const questions = list(object["questions"], 6);
  if (title.length < 3) problems.push("нет заголовка");
  if (what.length < 20) problems.push("нет описания того, что нужно сделать");
  if (acceptance.length < 1) problems.push("нет ни одного пункта приёмки — тогда «сделано» ничем не проверяется");
  if (clarity === "unclear" && questions.length === 0) problems.push("жалоба названа непонятной, но ни одного вопроса не задано");
  if (what && complaint && what.length > complaint.length * 6) problems.push("описание в разы длиннее самой жалобы — похоже на выдумывание");

  if (problems.length) return { problems };
  return {
    spec: {
      clarity: clarity as Spec["clarity"],
      title,
      what,
      acceptance,
      questions,
      instructionsSpotted: str(object["instructionsSpotted"], 300),
    },
    problems: [],
  };
}
