// The leads view: every listing that was judged, what was written for it, and when.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface LeadRow {
  id: string;
  source?: string;
  title?: string;
  url?: string;
  fit: "keep" | "drop";
  why?: string;
  pay?: string;
  role?: string;
  judgedAt: string;
  /** what lead-letter drafted for it, if anything */
  letter?: { subject: string; text?: string; file?: string; at: string };
  /** why a draft was refused by its verifier, if it was */
  rejected?: string[];
}

export interface LeadsView {
  listings: LeadRow[];
  counts: { judged: number; keep: number; drop: number; drafted: number; rejected: number };
  /** ISO of the newest triage record, or undefined when nothing was judged here yet */
  latestJudgedAt?: string;
}

interface StepRecord<T> { runId: string; cell: string; step: string; at: string; output: T }

/** The engine's records for one step, oldest first, at most `limit` newest files. Missing dir = nothing yet. */
export function readStepRecords<T = unknown>(root: string | undefined, cell: string, step: string, limit = 200): StepRecord<T>[] {
  if (!root) return [];
  const dir = join(root, cell, "records", step);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().slice(-limit);
  const out: StepRecord<T>[] = [];
  for (const f of files) {
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as StepRecord<T>);
    } catch {
      // a half-written record is not evidence; the next render sees the finished one
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

interface JudgedRecord {
  sent?: { id: string; title?: string; url?: string; source?: string }[];
  keep?: { id: string; why?: string; pay?: string; role?: string; url?: string; title?: string; source?: string }[];
  drop?: { id: string; why?: string; pay?: string; role?: string }[];
}
interface LetterRecord {
  drafted?: { id: string; subject: string; url?: string; title?: string; file?: string; letter?: string }[];
  rejected?: { id: string; problems: string[] }[];
}

/**
 * Every listing the rails judged, newest first, with the letter that was drafted for it. Built from the
 * engine's step records of `lead-triage/verify` and `lead-letter/verify` and nothing else: a later record
 * about the same listing wins, so a re-judged listing shows its latest verdict.
 */
export function leadsView(recordsRoot: string | undefined): LeadsView {
  const rows = new Map<string, LeadRow>();
  let latest: string | undefined;
  for (const r of readStepRecords<JudgedRecord>(recordsRoot, "lead-triage", "verify")) {
    const o = r.output ?? {};
    latest = r.at;
    const meta = new Map((o.sent ?? []).map((s) => [s.id, s]));
    const put = (id: string, fit: "keep" | "drop", v: { why?: string; pay?: string; role?: string; source?: string; title?: string; url?: string }) => {
      const m = meta.get(id);
      const row: LeadRow = { id, fit, judgedAt: r.at };
      const source = v.source ?? m?.source;
      const title = v.title ?? m?.title;
      const url = v.url ?? m?.url;
      if (source) row.source = source;
      if (title) row.title = title;
      if (url) row.url = url;
      if (v.why) row.why = v.why;
      if (v.pay) row.pay = v.pay;
      if (v.role) row.role = v.role;
      rows.set(id, row);
    };
    for (const k of o.keep ?? []) put(k.id, "keep", k);
    for (const x of o.drop ?? []) put(x.id, "drop", x);
  }
  let drafted = 0;
  let rejected = 0;
  for (const r of readStepRecords<LetterRecord>(recordsRoot, "lead-letter", "verify")) {
    const o = r.output ?? {};
    for (const l of o.drafted ?? []) {
      const row = rows.get(l.id);
      if (!row) continue;
      row.letter = { subject: l.subject, at: r.at, ...(l.letter ? { text: l.letter } : {}), ...(l.file ? { file: l.file } : {}) };
      delete row.rejected;
    }
    for (const x of o.rejected ?? []) {
      const row = rows.get(x.id);
      if (row && !row.letter) row.rejected = x.problems;
    }
  }
  const listings = [...rows.values()].sort((a, b) => (a.judgedAt < b.judgedAt ? 1 : a.judgedAt > b.judgedAt ? -1 : a.id.localeCompare(b.id)));
  for (const l of listings) {
    if (l.letter) drafted++;
    else if (l.rejected) rejected++;
  }
  return {
    listings,
    counts: { judged: listings.length, keep: listings.filter((l) => l.fit === "keep").length, drop: listings.filter((l) => l.fit === "drop").length, drafted, rejected },
    ...(latest ? { latestJudgedAt: latest } : {}),
  };
}
