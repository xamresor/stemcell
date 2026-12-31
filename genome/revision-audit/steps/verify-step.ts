// step "verify" — the model's audit is a claim; this keeps what holds up and turns it into decisions. Zero tokens.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { GatherOut } from "./gather-step.js";

export interface Verdict { id: string; status: "covered" | "partial" | "missing"; by: string[]; why: string }
export type Proposal =
  | { kind: "amend"; cell: string; for: string[]; what: string }
  | { kind: "forge"; name: string; domain: string; workflow?: string; consumes: string[]; produces: string[]; purpose: string; for: string[] }
  | { kind: "retire"; cell: string; for: string[]; what: string };

export interface Audit { verdicts: Verdict[]; proposals: Proposal[]; problems: string[] }

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const TYPE = /^task\.[a-z0-9_]+\.[a-z0-9_]+$/;

/** Pure: lines + what was sent → an audit that holds up, with every rejection named. */
export function parseAudit(answer: string, g: GatherOut): Audit {
  const problems: string[] = [];
  const verdicts: Verdict[] = [];
  const proposals: Proposal[] = [];
  const rowIds = new Set(g.rows.map((r) => r.id));
  const existing = new Map(g.catalog.map((c) => [c.name, c]));
  const seenRows = new Set<string>();

  for (const line of answer.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("```"))) {
    if (!line.startsWith("{")) { problems.push(`a line that is not an object: ${line.slice(0, 60)}`); continue; }
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { problems.push(`unparseable line: ${line.slice(0, 60)}`); continue; }

    if (typeof o["proposal"] === "string") {
      const kind = String(o["proposal"]);
      const forIds = strs(o["for"]).filter((id) => rowIds.has(id));
      if (kind === "forge") {
        const name = String(o["name"] ?? "").trim();
        const consumes = strs(o["consumes"]).filter((t) => TYPE.test(t));
        const produces = strs(o["produces"]).filter((t) => TYPE.test(t));
        if (!KEBAB.test(name)) { problems.push(`forge: "${name}" is not a kebab-case cell name`); continue; }
        if (existing.has(name)) { problems.push(`forge: "${name}" is already a cell`); continue; }
        if (!consumes.length || !produces.length) { problems.push(`forge ${name}: a cell needs at least one occasion in and one out (task.<domain>.<what>)`); continue; }
        if (!forIds.length) { problems.push(`forge ${name}: serves no requirement`); continue; }
        // the smith's survey rule, applied before a person is asked: a covering cell means reuse, not build
        const covering = g.catalog.filter((c) => consumes.every((t) => c.consumes.includes(t)) && produces.every((t) => c.produces.includes(t))).map((c) => c.name);
        if (covering.length) { problems.push(`forge ${name}: ${covering.join(", ")} already takes and gives exactly that — amend it instead`); continue; }
        const workflow = String(o["workflow"] ?? "").trim();
        proposals.push({ kind: "forge", name, domain: String(o["domain"] ?? "revision").trim() || "revision", ...(workflow ? { workflow } : {}), consumes, produces, purpose: String(o["purpose"] ?? "").trim(), for: forIds });
        continue;
      }
      if (kind === "amend" || kind === "retire") {
        const cell = String(o["cell"] ?? "").trim();
        const what = String(o["what"] ?? "").trim();
        if (!existing.has(cell)) { problems.push(`${kind}: "${cell}" is not a cell of this organism`); continue; }
        if (kind === "amend" && !forIds.length) { problems.push(`amend ${cell}: serves no requirement`); continue; }
        if (what.length < 5) { problems.push(`${kind} ${cell}: no explanation`); continue; }
        proposals.push({ kind, cell, for: forIds, what });
        continue;
      }
      problems.push(`unknown proposal kind: ${kind}`);
      continue;
    }

    const id = String(o["id"] ?? "").trim();
    const status = String(o["status"] ?? "").trim().toLowerCase();
    if (!rowIds.has(id)) { problems.push(`a verdict for a requirement that was never sent: ${id || "(empty)"}`); continue; }
    if (seenRows.has(id)) { problems.push(`two verdicts for ${id} — the second is ignored`); continue; }
    if (status !== "covered" && status !== "partial" && status !== "missing") { problems.push(`${id}: status "${status}" is not covered | partial | missing`); continue; }
    const by = strs(o["by"]).filter((c) => { const ok = existing.has(c); if (!ok) problems.push(`${id}: names a cell that is not there: ${c}`); return ok; });
    if (status !== "missing" && by.length === 0) { problems.push(`${id}: ${status} by nobody — that is missing`); verdicts.push({ id, status: "missing", by: [], why: String(o["why"] ?? "").trim() }); seenRows.add(id); continue; }
    seenRows.add(id);
    verdicts.push({ id, status: status as Verdict["status"], by, why: String(o["why"] ?? "").trim() });
  }
  for (const r of g.rows) if (!seenRows.has(r.id)) problems.push(`no verdict for ${r.id}`);
  return { verdicts, proposals, problems };
}

export function renderAudit(version: number, a: Audit, rows: GatherOut["rows"]): string {
  const req = new Map(rows.map((r) => [r.id, r.requirement]));
  const lines = [`# Аудит — ревизия ${version}`, ``, `| id | требование | статус | чем | почему |`, `|---|---|---|---|---|`];
  for (const v of a.verdicts) lines.push(`| ${v.id} | ${(req.get(v.id) ?? "").replace(/\|/g, "\\|")} | ${v.status} | ${v.by.join(", ") || "—"} | ${v.why.replace(/\|/g, "\\|")} |`);
  lines.push(``, `## Предложения`, ``);
  if (!a.proposals.length) lines.push(`нет — всё, что написано, покрыто`);
  for (const p of a.proposals) lines.push(p.kind === "forge" ? `- **forge \`${p.name}\`** (${p.for.join(", ")}): ${p.purpose} — takes ${p.consumes.join(", ")} → gives ${p.produces.join(", ")}` : `- **${p.kind} \`${p.cell}\`** (${p.for.join(", ") || "—"}): ${p.what}`);
  if (a.problems.length) lines.push(``, `## Отклонено проверкой`, ``, ...a.problems.map((p) => `- ${p}`));
  return lines.join("\n") + "\n";
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const g = ctx.state["gather"] as GatherOut | undefined;
  if (!g) return { output: null, needsHuman: "gather produced nothing — nothing to verify against" };
  const answer = ctx.state["judge"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");
  const audit = parseAudit(text, g);
  const cfg = ctx.config;
  const max = Number(cfg["maxProposals"] ?? 12);
  const dueHours = Number(cfg["dueHours"] ?? 168);

  const dir = join(ctx.paths.cellOut, "audits");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${g.version}.md`);
  writeFileSync(file, renderAudit(g.version, audit, g.rows));
  writeFileSync(join(dir, `${g.version}.json`), JSON.stringify({ version: g.version, ...audit }, null, 2));

  const asked = audit.proposals.slice(0, max);
  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [];
  asked.forEach((p, i) => {
    const id = `revision:${g.version}:${i + 1}`;
    const forText = p.for.length ? ` (${p.for.join(", ")})` : "";
    if (p.kind === "forge") {
      emit.push({
        type: "task.human.decision_requested",
        idempotency_key: `${id}:forge:${p.name}`,
        payload: {
          id, title: `Выковать «${p.name}»${forText}`,
          detail: `${p.purpose}\n\ntakes: ${p.consumes.join(", ")}\ngives: ${p.produces.join(", ")}\n\napprove — кузнец собирает клетку в стейдже; она попадёт в организм только пройдя тесты и health.\nskip — не сейчас.`,
          options: ["approve", "skip"], dueHours, askedBy: "revision-audit",
          // the smith's request shape, and the visa: only an approved forge becomes a build request
          subject: { kind: "forge", name: p.name, domain: p.domain, ...(p.workflow ? { workflow: p.workflow } : {}), consumes: p.consumes.join(","), produces: p.produces.join(","), purpose: p.purpose, for: p.for, revision: g.version, emitOn: { option: "approve", type: "task.cell.build_requested" } },
        },
      });
    } else {
      emit.push({
        type: "task.human.decision_requested",
        idempotency_key: `${id}:${p.kind}:${p.cell}`,
        payload: {
          id, title: `${p.kind === "amend" ? "Поправить" : "Убрать"} «${p.cell}»${forText}`,
          detail: `${p.what}\n\napprove — записать как принятое; кузнец, который правит существующие клетки, ещё не выкован, так что это решение ждёт его.\nskip — не сейчас.`,
          options: ["approve", "skip"], dueHours, askedBy: "revision-audit",
          subject: { kind: p.kind, cell: p.cell, what: p.what, for: p.for, revision: g.version },
        },
      });
    }
  });
  const counts = { rows: g.rows.length, covered: audit.verdicts.filter((v) => v.status === "covered").length, partial: audit.verdicts.filter((v) => v.status === "partial").length, missing: audit.verdicts.filter((v) => v.status === "missing").length, proposals: audit.proposals.length, asked: asked.length, problems: audit.problems.length };
  emit.push({ type: "task.revision.audited", payload: { version: g.version, verdicts: audit.verdicts, proposals: asked.map((p, i) => ({ ...p, decision: `revision:${g.version}:${i + 1}` })), problems: audit.problems, counts, file }, idempotency_key: `revision-audited:${g.version}` });

  const out = { version: g.version, ...audit, counts, file, emit };
  if (audit.verdicts.length < Math.ceil(g.rows.length / 2)) {
    return { output: { ...out, emit: [] }, needsHuman: `the model returned ${audit.verdicts.length} usable verdicts out of ${g.rows.length}: ${audit.problems.slice(0, 3).join("; ")}`, evidence: [file] };
  }
  return { output: out, evidence: [file] };
}
