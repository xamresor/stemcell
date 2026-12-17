// remember — a storefront's memory: the last manifest, the last audit, and the fate of each proposal.
//
// Three things arrive, told apart by the envelope's TYPE:
//   task.revision.manifested  the text became rows → keep text + rows (+ version)
//   task.revision.audited     the rows were audited → keep verdicts + proposals
//   task.human.decided        a person chose on a decision `revision:<v>:<n>` → keep the choice
// A render (no envelope) changes nothing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const storePath = (paths) => join(paths.cellOut, "state.json");
const EMPTY = { version: 0, text: "", by: "", rows: [], problems: [], redactions: [], audit: null, decisions: {} };

export function readStore(path) {
  if (!existsSync(path)) return { ...EMPTY };
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" ? { ...EMPTY, ...v } : { ...EMPTY };
  } catch {
    return { ...EMPTY };
  }
}

export default async function remember(ctx) {
  const path = storePath(ctx.paths);
  const s = readStore(path);
  const p = ctx.input ?? {};
  let changed = false;

  if (ctx.type === "task.revision.manifested") {
    s.version = Number(p.version ?? 0);
    s.text = String(p.text ?? "");
    s.by = String(p.by ?? "");
    s.rows = Array.isArray(p.rows) ? p.rows : [];
    s.problems = Array.isArray(p.problems) ? p.problems : [];
    s.redactions = Array.isArray(p.redactions) ? p.redactions : [];
    s.audit = null; // a new manifest has not been audited yet
    s.decisions = {};
    changed = true;
  } else if (ctx.type === "task.revision.audited") {
    if (Number(p.version ?? 0) === s.version) {
      s.audit = { verdicts: Array.isArray(p.verdicts) ? p.verdicts : [], proposals: Array.isArray(p.proposals) ? p.proposals : [], problems: Array.isArray(p.problems) ? p.problems : [], counts: p.counts ?? {} };
      changed = true;
    }
  } else if (ctx.type === "task.human.decided") {
    const id = String(p.id ?? "");
    if (/^revision:\d+:\d+$/.test(id)) {
      s.decisions[id] = { chose: String(p.chose ?? ""), by: String(p.decidedBy ?? ""), at: String(p.decidedAt ?? p.at ?? "") };
      changed = true;
    }
  }

  if (changed) {
    mkdirSync(ctx.paths.cellOut, { recursive: true });
    writeFileSync(path, JSON.stringify(s, null, 2));
  }
  return { output: { ...s, changed }, ...(changed ? { evidence: [path] } : {}) };
}
