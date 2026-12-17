#!/usr/bin/env npx tsx
// Synthetic картотека — a realistic boutique executive-search dataset (Baltics flavour) so the
// read-only crm-view has something honest to render before Anna's real intake. Deliberately
// seeds a few OVERDUE follow-ups, COLD candidacies, and one record near its GDPR delete_after,
// so the tracker-facing panels aren't empty. No PII — invented people.
//
//   npx tsx src/seed.ts            → writes data/ under the cell
//   npx tsx src/seed.ts --dir X    → writes into X
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CrmStore,
  type Person,
  type Company,
  type Assignment,
  type Candidacy,
  type Activity,
  type Gdpr,
  validateStore,
} from "../steps/schema.js";

const DAY = 86_400_000;
// A fixed clock passed in keeps the dataset reproducible for tests; the CLI uses real now.
export function buildStore(nowMs: number): CrmStore {
  const iso = (deltaDays: number) => new Date(nowMs + deltaDays * DAY).toISOString().slice(0, 10);
  const isoT = (deltaDays: number) => new Date(nowMs + deltaDays * DAY).toISOString();

  const gdpr = (o: Partial<Gdpr> & Pick<Gdpr, "source_of_data">): Gdpr => ({
    legal_basis: "legitimate_interest",
    legal_basis_purpose: "active search",
    outcome_status: "active",
    last_contact_date: iso(-10),
    delete_after: iso(700), // ~2y default ceiling
    ...o,
  });

  const companies: Company[] = [
    { id: "co_baltcap", name: "Baltic Capital Group", industry: "Private Equity", location: "Riga, LV", website: "balticcapital.lv", status: "client", created: isoT(-120), updated: isoT(-5) },
    { id: "co_nordfin", name: "NordFin Bank", industry: "Banking", location: "Tallinn, EE", website: "nordfin.ee", status: "client", created: isoT(-90), updated: isoT(-8) },
    { id: "co_greengrid", name: "GreenGrid Energy", industry: "Renewables", location: "Vilnius, LT", website: "greengrid.lt", status: "prospect", created: isoT(-30), updated: isoT(-3) },
    // target/employer companies (market map) — not clients
    { id: "co_daugava", name: "Daugava Bank", industry: "Banking", location: "Riga, LV", status: "prospect", off_limits: true, off_limits_until: iso(120), created: isoT(-200), updated: isoT(-200) },
    { id: "co_amber", name: "Amber Bank", industry: "Banking", location: "Riga, LV", status: "prospect", created: isoT(-200), updated: isoT(-200) },
    { id: "co_balticgrid", name: "Baltic Grid", industry: "Energy", location: "Vilnius, LT", status: "prospect", created: isoT(-200), updated: isoT(-200) },
  ];

  const P = (
    id: string,
    first: string,
    last: string,
    title: string,
    companyId: string,
    o: Partial<Person> = {},
  ): Person => ({
    id,
    first_name: first,
    last_name: last,
    emails: [`${first.toLowerCase()}.${last.toLowerCase()}@example.com`],
    phones: ["+371 2xxxxxxx"],
    linkedin_url: `linkedin.com/in/${first.toLowerCase()}${last.toLowerCase()}`,
    location_city: "Riga",
    country: "LV",
    current_title: title,
    current_company_id: companyId,
    seniority: "C-level",
    skills: [],
    status: "active",
    tags: [],
    gdpr: gdpr({ source_of_data: "linkedin" }),
    created: isoT(-60),
    updated: isoT(-6),
    ...o,
  });

  const people: Person[] = [
    // candidates for the CFO search (co_baltcap)
    P("p_kalnins", "Andris", "Kalniņš", "Finance Director", "co_amber", { seniority: "C-1", functional_area: "Finance", rating: 5, tags: ["cfo-track"] }),
    P("p_ozola", "Līga", "Ozola", "Group CFO", "co_daugava", { functional_area: "Finance", rating: 4, gdpr: gdpr({ source_of_data: "referral", legal_basis: "consent", consent_given: true, consent_date: iso(-40), consent_expiry: iso(320) }) }),
    P("p_berzins", "Jānis", "Bērziņš", "Head of Finance", "co_nordfin", { functional_area: "Finance", rating: 3 }),
    P("p_saar", "Kristjan", "Saar", "CFO", "co_balticgrid", { location_city: "Tallinn", country: "EE", functional_area: "Finance", rating: 4 }),
    // candidates for the CTO search (co_nordfin)
    P("p_petrov", "Maksim", "Petrov", "VP Engineering", "co_greengrid", { functional_area: "Technology", rating: 5, tags: ["cto-track"] }),
    P("p_liepa", "Marta", "Liepa", "Head of Engineering", "co_amber", { functional_area: "Technology", rating: 4 }),
    P("p_kask", "Toomas", "Kask", "Director of Platform", "co_balticgrid", { location_city: "Vilnius", country: "LT", functional_area: "Technology", rating: 3 }),
    // candidates for the COO search (co_greengrid)
    P("p_zarina", "Ilze", "Zariņa", "Operations Director", "co_baltcap", { functional_area: "Operations", rating: 4 }),
    P("p_mets", "Priit", "Mets", "Chief Operating Officer", "co_nordfin", { functional_area: "Operations", rating: 3 }),
    // one placed, one do-not-contact, one near retention
    P("p_vitols", "Roberts", "Vītols", "CFO", "co_greengrid", { status: "placed", functional_area: "Finance", gdpr: gdpr({ source_of_data: "referral", outcome_status: "placed", delete_after: iso(360) }) }),
    P("p_krastins", "Edgars", "Krastiņš", "Finance Manager", "co_nordfin", { status: "do_not_contact", gdpr: gdpr({ source_of_data: "linkedin", do_not_contact: true, dnc_reason: "candidate_request", dnc_date: iso(-15), outcome_status: "withdrawn" }) }),
    P("p_ratniece", "Baiba", "Ratniece", "Financial Controller", "co_amber", { gdpr: gdpr({ source_of_data: "job_board", outcome_status: "unsuccessful", last_contact_date: iso(-175), delete_after: iso(12), retention_review: true }) }),
    // client-side contacts (people, unified table)
    P("c_baltcap", "Elīna", "Grava", "Managing Partner", "co_baltcap", { seniority: "Partner", gdpr: gdpr({ source_of_data: "client", legal_basis: "contract" }) }),
    P("c_nordfin", "Henrik", "Tamm", "CEO", "co_nordfin", { location_city: "Tallinn", country: "EE", gdpr: gdpr({ source_of_data: "client", legal_basis: "contract" }) }),
  ];

  const assignments: Assignment[] = [
    { id: "as_cfo", ref: "BCG-CFO-01", role_title: "Chief Financial Officer", client_company_id: "co_baltcap", client_contact_ids: ["c_baltcap"], engagement_type: "retained", fee: 45000, fee_currency: "EUR", probability: 70, status: "open", spec: "PE-backed group CFO, IFRS, M&A", target_company_ids: ["co_daugava", "co_amber"], headcount: 1, opened: iso(-35) },
    { id: "as_cto", ref: "NF-CTO-02", role_title: "Chief Technology Officer", client_company_id: "co_nordfin", client_contact_ids: ["c_nordfin"], engagement_type: "retained", fee: 52000, fee_currency: "EUR", probability: 55, status: "open", spec: "Core banking modernisation, cloud", target_company_ids: ["co_amber", "co_balticgrid"], headcount: 1, opened: iso(-22) },
    { id: "as_coo", ref: "GG-COO-03", role_title: "Chief Operating Officer", client_company_id: "co_greengrid", client_contact_ids: [], engagement_type: "contingent", fee: 38000, fee_currency: "EUR", probability: 30, status: "on_hold", spec: "Scale-up renewables ops", target_company_ids: ["co_balticgrid"], headcount: 1, opened: iso(-12) },
  ];

  const C = (id: string, person: string, assignment: string, stage: Candidacy["stage"], o: Partial<Candidacy> = {}): Candidacy => ({
    id,
    person_id: person,
    assignment_id: assignment,
    role_on_mandate: "candidate",
    stage,
    source: "search",
    last_activity_at: iso(-8),
    created: iso(-30),
    updated: iso(-8),
    ...o,
  });

  const candidacies: Candidacy[] = [
    // CFO search — a full funnel
    C("cd_1", "p_kalnins", "as_cfo", "Interview", { tier: "Gold", next_action_date: iso(-2), last_activity_at: iso(-3), client_feedback: "Strong, wants 2nd round" }), // OVERDUE next action
    C("cd_2", "p_ozola", "as_cfo", "Submitted to Client", { tier: "Gold", next_action_date: iso(3), last_activity_at: iso(-1) }),
    C("cd_3", "p_berzins", "as_cfo", "Screening", { tier: "Silver", last_activity_at: iso(-20) }), // COLD
    C("cd_4", "p_saar", "as_cfo", "Contacted", { tier: "Silver", last_activity_at: iso(-4) }),
    C("cd_5", "p_ratniece", "as_cfo", "Sourced", { role_on_mandate: "benchmark", tier: "Bronze", last_activity_at: iso(-170), disqualify_reason: "Not interested" }),
    // CTO search
    C("cd_6", "p_petrov", "as_cto", "Offer", { tier: "Gold", next_action_date: iso(1), last_activity_at: iso(-1), client_feedback: "Preferred candidate" }),
    C("cd_7", "p_liepa", "as_cto", "Interview", { tier: "Gold", next_action_date: iso(-5), last_activity_at: iso(-6) }), // OVERDUE
    C("cd_8", "p_kask", "as_cto", "Screening", { tier: "Silver", last_activity_at: iso(-18) }), // COLD
    C("cd_9", "c_nordfin", "as_cto", "Sourced", { role_on_mandate: "source", last_activity_at: iso(-9) }),
    // COO search
    C("cd_10", "p_zarina", "as_coo", "Contacted", { tier: "Gold", next_action_date: iso(2), last_activity_at: iso(-2) }),
    C("cd_11", "p_mets", "as_coo", "Sourced", { tier: "Silver", last_activity_at: iso(-11) }),
    // placed
    C("cd_12", "p_vitols", "as_cfo", "Placed", { tier: "Gold", last_activity_at: iso(-25) }),
  ];

  const A = (id: string, type: Activity["type"], body: string, pt: Activity["parent_type"], pid: string, o: Partial<Activity> = {}): Activity => ({
    id,
    type,
    body,
    date: iso(-6),
    author: "Anna",
    parent_type: pt,
    parent_id: pid,
    ...o,
  });

  const activities: Activity[] = [
    A("ac_1", "call", "Intro call — open to a move for the right PE mandate", "candidacy", "cd_1", { date: iso(-9) }),
    A("ac_2", "note", "Client wants a second interview; schedule this week", "candidacy", "cd_1", { date: iso(-3), follow_up_date: iso(-2), done: false }), // OVERDUE follow-up
    A("ac_3", "email", "Sent shortlist of 3 to Elīna", "assignment", "as_cfo", { date: iso(-1) }),
    A("ac_4", "meeting", "Coffee — very interested, notice period 3 months", "candidacy", "cd_2", { date: iso(-1), follow_up_date: iso(3), done: false }),
    A("ac_5", "note", "Promised to send JD by EOD", "candidacy", "cd_4", { date: iso(-4), follow_up_date: iso(0), done: false }), // DUE today
    A("ac_6", "call", "Offer verbally accepted, awaiting paperwork", "candidacy", "cd_6", { date: iso(-1), follow_up_date: iso(1), done: false }),
    A("ac_7", "note", "Chase for interview feedback", "candidacy", "cd_7", { date: iso(-6), follow_up_date: iso(-5), done: false }), // OVERDUE
    A("ac_8", "email", "Screening questionnaire sent", "candidacy", "cd_8", { date: iso(-18) }),
    A("ac_9", "meeting", "BD lunch — GreenGrid may retain us for COO", "company", "co_greengrid", { date: iso(-12) }),
    A("ac_10", "note", "Placed — invoice sent, guarantee 6mo", "candidacy", "cd_12", { date: iso(-25), done: true }),
    A("ac_11", "note", "Retention review due — unsuccessful, last contact 175d ago", "person", "p_ratniece", { date: iso(-2), follow_up_date: iso(1), done: false }),
  ];

  return { people, companies, assignments, candidacies, activities };
}

export function writeStore(dir: string, store: CrmStore): void {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  for (const sub of ["person", "company", "assignment"]) mkdirSync(join(dir, sub), { recursive: true });
  const w = (p: string, v: unknown) => writeFileSync(join(dir, p), JSON.stringify(v, null, 2));
  store.people.forEach((p) => w(join("person", `${p.id}.json`), p));
  store.companies.forEach((c) => w(join("company", `${c.id}.json`), c));
  store.assignments.forEach((a) => w(join("assignment", `${a.id}.json`), a));
  w("candidacies.json", store.candidacies); // flat index — the query hotspot
  w("activities.json", store.activities);
}

// CLI
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const CELL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const dirFlag = process.argv.indexOf("--dir");
  const dir = dirFlag >= 0 ? resolve(process.argv[dirFlag + 1]!) : join(CELL_ROOT, "data");
  const store = buildStore(Date.now());
  const v = validateStore(store);
  if (!v.ok) {
    console.error("❌ synthetic store fails schema:\n" + v.errors.join("\n"));
    process.exit(1);
  }
  writeStore(dir, store);
  console.log(
    `🌱 seeded ${store.people.length} people · ${store.companies.length} companies · ${store.assignments.length} assignments · ${store.candidacies.length} candidacies · ${store.activities.length} activities → ${dir}`,
  );
}
