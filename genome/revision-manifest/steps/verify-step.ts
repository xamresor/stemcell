// step "verify" — a row whose quote is not in the text is not a row. Zero tokens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { BriefOut } from "./brief-step.js";

export interface Row { id: string; quote: string; requirement: string; implicit: boolean; status: "open" | "question" }
export interface ManifestOut {
  version: number;
  rows: Row[];
  problems: string[];
  counts: { rows: number; implicit: number; dropped: number };
  file: string;
  text: string;
  emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[];
}

const squash = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").replace(/[«»"“”„']/g, "").trim();

/** Pure: the model's lines + the text → rows that hold up, and every way the answer was wrong. */
export function parseRows(answer: string, text: string): { rows: Row[]; problems: string[] } {
  const rows: Row[] = [];
  const problems: string[] = [];
  const hay = squash(text);
  const seen = new Set<string>();
  let n = 0;
  for (const line of answer.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("```"))) {
    if (!line.startsWith("{")) { problems.push(`a line that is not a row: ${line.slice(0, 60)}`); continue; }
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { problems.push(`unparseable line: ${line.slice(0, 60)}`); continue; }
    const quote = String(o["quote"] ?? "").trim();
    const requirement = String(o["requirement"] ?? "").trim();
    const implicit = o["implicit"] === true;
    if (quote.length < 3) { problems.push(`a row without a quote: ${requirement.slice(0, 60) || "(empty)"}`); continue; }
    if (!hay.includes(squash(quote))) { problems.push(`a quote that is not in the text: "${quote.slice(0, 60)}"`); continue; }
    if (requirement.length < 5) { problems.push(`"${quote.slice(0, 40)}": no requirement sentence`); continue; }
    const key = squash(requirement);
    if (seen.has(key)) { problems.push(`duplicate requirement: ${requirement.slice(0, 60)}`); continue; }
    seen.add(key);
    n++;
    rows.push({ id: `R${String(n).padStart(2, "0")}${implicit ? "i" : ""}`, quote, requirement, implicit, status: implicit ? "question" : "open" });
  }
  return { rows, problems };
}

export function renderManifest(version: number, rows: Row[], by: string): string {
  const lines = [`---`, `version: ${version}`, `by: ${JSON.stringify(by)}`, `rows: ${rows.length}`, `---`, ``, `# Требования — ревизия ${version}`, ``, `| id | требование | слова владельца | статус |`, `|---|---|---|---|`];
  for (const r of rows) lines.push(`| ${r.id} | ${r.requirement.replace(/\|/g, "\\|")} | «${r.quote.replace(/\|/g, "\\|")}» | ${r.status} |`);
  return lines.join("\n") + "\n";
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const brief = ctx.state["brief"] as BriefOut | undefined;
  if (!brief) return { output: null, needsHuman: "brief produced nothing — nothing to verify" };
  if (brief.sent === 0) return { output: { version: 0, rows: [], problems: [], counts: { rows: 0, implicit: 0, dropped: 0 }, file: "", text: "", emit: [] } satisfies ManifestOut };

  const answer = ctx.state["atomise"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const { rows, problems } = parseRows(text, brief.text);
  const minRows = Number(ctx.config["minRows"] ?? 1);

  const dir = join(ctx.paths.cellOut, "manifests");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${brief.version}.md`);
  writeFileSync(file, renderManifest(brief.version, rows, brief.by));
  writeFileSync(join(dir, `${brief.version}.json`), JSON.stringify({ version: brief.version, by: brief.by, rows, problems }, null, 2));

  const out: ManifestOut = {
    version: brief.version,
    rows,
    problems,
    counts: { rows: rows.length, implicit: rows.filter((r) => r.implicit).length, dropped: problems.length },
    file,
    text: brief.text,
    emit: [{ type: "task.revision.manifested", payload: { version: brief.version, by: brief.by, text: brief.text, rows, problems, redactions: brief.redactions }, idempotency_key: `revision-manifested:${brief.version}` }],
  };
  if (rows.length < minRows) {
    return { output: { ...out, emit: [] }, needsHuman: `the description produced ${rows.length} usable requirement(s): ${problems.slice(0, 3).join("; ") || "the model returned nothing usable"}`, evidence: [file] };
  }
  return { output: out, evidence: [file] };
}
