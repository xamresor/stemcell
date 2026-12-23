// A table as a person reads it, in the question and in the mail. Nothing of it is left out: a person says yes to what is
// signed, so a sign that no screen shows is written as its number, and a line break cannot begin a line of its own.
// The partner-gateway has the same file: a worker does not import another one.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/u;
const plain = (v: unknown): string => {
  if (typeof v !== "string") return JSON.stringify(v) ?? "nothing";
  if (v !== "" && v === v.trim() && !HIDDEN.test(v)) return v;
  return [...JSON.stringify(v)].map((c) => (HIDDEN.test(c) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c)).join("");
};
const isTable = (v: unknown): v is object => typeof v === "object" && v !== null && Object.keys(v).length > 0;

export function inWords(v: unknown, deep = 0): string {
  const pad = "  ".repeat(deep);
  if (!isTable(v)) return pad + plain(v);
  if (Array.isArray(v)) return v.map((x) => `${pad}- ${inWords(x, deep + 1).trimStart()}`).join("\n");
  return Object.entries(v).map(([k, x]) => (isTable(x) ? `${pad}${plain(k)}:\n${inWords(x, deep + 1)}` : `${pad}${plain(k)}: ${plain(x)}`)).join("\n");
}
