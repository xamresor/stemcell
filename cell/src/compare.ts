// compare — did the code path reach the same DECISION as the model? Field by field, not by hash.
//
// WHY (2026-12-17). A shadow step ran code beside the model and compared the two outputs by hash. A model
// step returns raw text, and the text carries free wording, so a code path that agreed on every verdict
// still never matched: the clean window that licenses ai → code could not fill for any real step. The fix
// is the one trevhud/rote uses (its proof.py): name the fields that ARE the decision, compare only those,
// and let the wording differ.
//
// A step declares it in its manifest:
//
//   [steps.compare]
//   format = "jsonl"     # how to read a text answer: "jsonl" (one object per line) or "json"
//   key = "id"           # match records by this field; without it, by position
//   equal = ["fit"]      # the decision: these fields must agree
//   dear = ["keep"]      # answers that must not get lost
//
// WHY `dear` (2026-12-24). Code was learned from 160 answers of a live bot that looks for orders. Its last rule, "whatever
// I have no rule for is no order", was right 47 times and threw five orders away. On the answers that its writer had not seen
// the code gave seven of eight like the model, and lost four of the seven orders among them. A percentage of all the answers
// hardly shows that, because orders are rare.
//
// THREE answers, not two. `matched: undefined` means nothing was compared — both sides had no records.
// That is "not judged", and it must not count toward a clean window: insufficient evidence is not a
// verdict (the same law the nurse lives by). rote says it the same way — "same result" is never claimed
// from zero compared fields.
//
// Values are normalized before comparing: text is trimmed, case-folded and its spaces collapsed; numbers
// are rounded to the cent. Without a `compare` block a step is compared the old way, by hash.
export interface CompareSpec {
  /** how to read a text answer */
  format: "jsonl" | "json";
  /** match records by this field; absent = by position */
  key?: string;
  /** the fields that are the decision — dotted paths ("price.from") */
  equal: string[];
  /** values of these fields that must not get lost: an order that is thrown away is gone, and one too many costs a look */
  dear?: (string | number | boolean)[];
}

export interface CompareResult {
  /** undefined = nothing was compared, so there is no verdict */
  matched: boolean | undefined;
  /** field values compared */
  compared: number;
  /** what differed, for the person (or the smith) who has to fix the code path — capped */
  differing: string[];
  /** the first one holds an answer that must not get lost, and the second one has lost it */
  lost?: true;
}

/** How `differing` is worded, for whoever reads it. */
export interface CompareWords {
  /** what the two sides are called */
  names: readonly [string, string];
  /** say both values too. Not for the journal: it holds no content of anybody's letters */
  values?: boolean;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Strip a markdown fence the model wrapped its answer in. */
const unfence = (t: string): string => t.replace(/^\s*```[a-zA-Z]*\s*\n?/, "").replace(/\n?```\s*$/, "");

/** The value in an answer, also when the model said something before and after it. */
function jsonIn(t: string): unknown {
  const from = t.search(/[[{]/);
  const whole = from < 0 ? "" : t.slice(from, t.lastIndexOf(t[from] === "[" ? "]" : "}") + 1);
  for (const part of [t, whole]) {
    try {
      return JSON.parse(part) as unknown;
    } catch {
      // the next one
    }
  }
  return undefined;
}

function fromText(text: string, format: CompareSpec["format"]): Rec[] {
  const t = unfence(text).trim();
  if (!t) return [];
  if (format === "json") {
    const v = jsonIn(t);
    return Array.isArray(v) ? v.filter(isRec) : isRec(v) ? [v] : [];
  }
  const out: Rec[] = [];
  for (const line of t.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("{")) continue; // prose around the answer is the model's noise, not a record
    try {
      const v: unknown = JSON.parse(l);
      if (isRec(v)) out.push(v);
    } catch {
      // a half line is not a record
    }
  }
  return out;
}

/** An output in any of the shapes a step returns → its records. */
export function recordsOf(output: unknown, format: CompareSpec["format"]): Rec[] {
  if (typeof output === "string") return fromText(output, format);
  if (Array.isArray(output)) return output.filter(isRec);
  if (!isRec(output)) return [];
  if (Array.isArray(output.records)) return output.records.filter(isRec);
  if (typeof output.text === "string" && Object.keys(output).length === 1) return fromText(output.text, format);
  return [output];
}

const at = (rec: Rec, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (isRec(v) ? v[k] : undefined), rec);

function norm(v: unknown): string {
  if (typeof v === "number") return (Math.round(v * 100) / 100).toFixed(2);
  if (typeof v === "string") {
    const s = v.trim().toLowerCase().replace(/\s+/g, " ");
    return /^-?\d+(\.\d+)?$/.test(s) ? (Math.round(Number(s) * 100) / 100).toFixed(2) : s;
  }
  return JSON.stringify(v) ?? "undefined";
}

const MAX_DIFF = 10;
const short = (v: unknown): string => (JSON.stringify(v) ?? "nothing").slice(0, 60);

export function compareOutputs(spec: CompareSpec, aiOutput: unknown, codeOutput: unknown, { names, values }: CompareWords = { names: ["ai", "code"] }): CompareResult {
  const ai = recordsOf(aiOutput, spec.format);
  const code = recordsOf(codeOutput, spec.format);
  const differing: string[] = [];
  const dear = new Set((spec.dear ?? []).map(norm));
  const isDear = (a: Rec, f: string): boolean => dear.has(norm(at(a, f)));
  let lost = false;
  let compared = 0;
  const pair = (label: string, a: Rec, c: Rec) => {
    for (const f of spec.equal) {
      compared++;
      const [x, y] = [at(a, f), at(c, f)];
      if (norm(x) === norm(y)) continue;
      differing.push(`${label}${f}${values ? ` ${short(y)} (${names[0]} ${short(x)})` : ""}`);
      lost ||= isDear(a, f);
    }
  };
  const missing = (a: Rec): void => void (lost ||= spec.equal.some((f) => isDear(a, f)));
  if (spec.key) {
    const k = spec.key;
    const byKey = new Map(code.map((r) => [norm(r[k]), r]));
    const seen = new Set<string>();
    for (const a of ai) {
      const id = norm(a[k]);
      seen.add(id);
      const c = byKey.get(id);
      if (c) pair(`${String(a[k])}.`, a, c);
      else {
        differing.push(`${String(a[k])} (missing in ${names[1]})`);
        missing(a);
      }
    }
    for (const c of code) if (!seen.has(norm(c[k]))) differing.push(`${String(c[k])} (missing in ${names[0]})`);
  } else {
    if (ai.length !== code.length) differing.push(`count: ${names[0]} ${ai.length}, ${names[1]} ${code.length}`);
    ai.forEach((a, i) => (code[i] ? pair(`#${i + 1}.`, a, code[i]) : missing(a)));
  }
  if (compared === 0 && differing.length === 0) return { matched: undefined, compared: 0, differing: [] };
  return { matched: differing.length === 0, compared, differing: differing.slice(0, MAX_DIFF), ...(lost ? { lost } : {}) };
}
