// step "write" — rows become cards, matched before created, never overwriting what is already there.
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { Company, Person } from "../../../contracts/crm.js";
import { toIsoDate, type Row } from "./csv.js";
import type { ParseOut } from "./parse-step.js";
import { companyPath, personPath, readStore, writeJsonAtomic, type Store } from "./store.js";

const norm = (s: string): string => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const slug = (s: string): string => norm(s).replace(/\s+/g, "_").slice(0, 40) || "x";
const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export interface ImportOptions { today: string; source: string; retentionDays: number; legalBasis: string; defaultLastContact?: string }
export interface Merged { people: Person[]; companies: Company[]; created: number; matched: number; organisations: number }

/** Pure: rows into a store. Returns only the cards that changed. */
export function merge(store: Store, rows: Row[], o: ImportOptions): Merged {
  const people = store.people.map((p) => ({ ...p }));
  const companies = store.companies.map((c) => ({ ...c }));
  const taken = new Set([...people.map((p) => p.id), ...companies.map((c) => c.id)]);
  const now = `${o.today}T12:00:00.000Z`;
  const changedPeople = new Set<Person>();
  const changedCompanies = new Set<Company>();
  let created = 0, matched = 0, organisations = 0;
  const fresh = (prefix: string, base: string) => { let id = `${prefix}_${slug(base)}`; for (let n = 2; taken.has(id); n++) id = `${prefix}_${slug(base)}_${n}`; taken.add(id); return id; };

  const ensureCompany = (name: string): Company => {
    let c = companies.find((x) => norm(x.name) === norm(name));
    if (!c) { c = { id: fresh("co", name), name: name.trim(), status: "prospect", created: now, updated: now }; companies.push(c); changedCompanies.add(c); organisations++; }
    return c;
  };

  for (const r of rows) {
    let p = r.emails.length ? people.find((x) => x.emails.some((e) => r.emails.includes(e.toLowerCase()))) : undefined;
    p ??= people.find((x) => norm(`${x.first_name} ${x.last_name}`) === norm(`${r.first_name} ${r.last_name}`));
    const company = r.organisation ? ensureCompany(r.organisation) : undefined;
    const lastContact = r.last_contact ?? o.defaultLastContact ?? o.today;
    if (!p) {
      created++;
      p = {
        id: fresh("p", `${r.first_name} ${r.last_name}`),
        first_name: r.first_name, last_name: r.last_name,
        emails: [...r.emails], phones: [], skills: [], tags: [...r.tags], status: "active",
        ...(r.title ? { current_title: r.title } : {}),
        ...(company ? { current_company_id: company.id } : {}),
        ...(r.linkedin_url ? { linkedin_url: r.linkedin_url } : {}),
        gdpr: { legal_basis: o.legalBasis, source_of_data: o.source, outcome_status: "active", last_contact_date: lastContact, delete_after: addDays(lastContact, o.retentionDays) },
        created: now, updated: now,
      };
      people.push(p);
      changedPeople.add(p);
      continue;
    }
    // matched: fill the gaps, never overwrite — the book knows more than the spreadsheet does
    matched++;
    let touched = false;
    for (const e of r.emails) if (!p.emails.some((x) => x.toLowerCase() === e)) { p.emails.push(e); touched = true; }
    if (!p.current_title && r.title) { p.current_title = r.title; touched = true; }
    if (!p.current_company_id && company) { p.current_company_id = company.id; touched = true; }
    if (!p.linkedin_url && r.linkedin_url) { p.linkedin_url = r.linkedin_url; touched = true; }
    for (const t of r.tags) if (!p.tags.includes(t)) { p.tags.push(t); touched = true; }
    if (touched) { p.updated = now; changedPeople.add(p); }
  }
  return { people: [...changedPeople], companies: [...changedCompanies], created, matched, organisations };
}

/** The calendar day of a moment on this organism's clock (`timezone` in config/organism.json), not on UTC's. */
export const localDay = (ms: number, timeZone: unknown): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: String(timeZone ?? "UTC"), year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** Which rows and why, so a person can fix them in the file; the first few, the run record has all. */
const skippedText = (skipped: ParseOut["skipped"]): string =>
  skipped.slice(0, 5).map((s) => `line ${s.line}: ${s.why}`).join("; ") + (skipped.length > 5 ? "; …" : "");

export default async function writeStep(ctx: StepContext): Promise<StepResult> {
  const parsed = ctx.state["parse"] as ParseOut | undefined;
  if (!parsed) return { output: null, needsHuman: "parse produced nothing — there is nothing to write" };
  const cfg = ctx.config;
  const today = localDay(Date.now(), cfg["timezone"]);
  const declaredLast = String(cfg["defaultLastContact"] ?? "").trim();
  const defaultLast = toIsoDate(declaredLast);
  if (declaredLast && !defaultLast) return { output: null, needsHuman: `defaultLastContact is "${declaredLast}" — it must be a real date, YYYY-MM-DD` };
  const m = merge(readStore(parsed.dataDir), parsed.rows, { today, source: parsed.source, retentionDays: Number(cfg["retentionDays"] ?? 1095), legalBasis: String(cfg["defaultLegalBasis"] ?? "legitimate_interest"), ...(defaultLast ? { defaultLastContact: defaultLast } : {}) });

  const files: string[] = [];
  for (const p of m.people) { const f = personPath(parsed.dataDir, p.id); writeJsonAtomic(f, p); files.push(f); }
  for (const c of m.companies) { const f = companyPath(parsed.dataDir, c.id); writeJsonAtomic(f, c); files.push(f); }

  const source = String(ctx.input["source"] ?? ctx.runId);
  const reply = `Imported ${parsed.source.replace(/^import:/, "")}: ${m.created} new people, ${m.matched} already in the book, ${m.organisations} new organisations${parsed.skipped.length ? `, ${parsed.skipped.length} rows skipped (${skippedText(parsed.skipped)})` : ""}.`;
  const emit: { type: string; payload: Record<string, unknown>; idempotency_key: string }[] = [
    { type: "task.crm.imported", payload: { file: parsed.source, created: m.created, matched: m.matched, organisations: m.organisations, skipped: parsed.skipped.length }, idempotency_key: `crm-imported:${source}` },
  ];
  if (files.length) emit.push({ type: "task.crm.refresh_due", payload: { why: "an import just landed" }, idempotency_key: `crm-refresh:${source}` });
  const chatId = Number(ctx.input["chat_id"]);
  if (Number.isFinite(chatId) && chatId !== 0) emit.push({ type: "task.comms.telegram_reply_requested", payload: { chat_id: chatId, text: reply }, idempotency_key: `reply:tg:${source}` });
  const replyTo = String(ctx.input["reply_to"] ?? "").trim();
  if (replyTo) emit.push({ type: "task.comms.mail_send_requested", payload: { to: replyTo, subject: "Re: import", text: reply }, idempotency_key: `reply:mail:${source}` });

  return { output: { created: m.created, matched: m.matched, organisations: m.organisations, skipped: parsed.skipped, files: files.length, reply, emit }, ...(files.length ? { evidence: files } : {}) };
}
