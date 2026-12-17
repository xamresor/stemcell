// CRM V1 schema — the five load-bearing tables + the GDPR block, per
// Executive-search shaped but lean (solo practice).
//
// The one decision everything hangs on: the pipeline STAGE lives on `candidacy`
// (person × assignment), never on the person — one senior sits at different stages on
// different searches. `candidacy` is the spine; the view and the tracker read it.
//
// These types are the contract `contact-intake.record` will validate against (evidence-wins:
// a card is built from schema-checked fields, not from the agent's word). The validators here
// are deliberately small — required fields + enum membership — not a schema framework.

// The stage list below is the DEFAULT vocabulary — a recruiter's. Since 2026-09-09 a deployment may bring
// its own (`config.stages`, `config.engagementTypes`, `config.relationshipLevels`): a consultant's картотека
// says Enquiry → Call → Proposal → Agreed → Delivered, and the rule does not change — the stage still lives
// on the junction. The validators take the vocabulary as a parameter for that reason.
export const STAGES = [
  "Sourced",
  "Contacted",
  "Screening",
  "Submitted to Client",
  "Interview",
  "Offer",
  "Placed",
] as const;
export type Stage = (typeof STAGES)[number];

export const PERSON_STATUS = ["active", "placed", "do_not_contact", "archived"] as const;
export const ROLE_ON_MANDATE = ["candidate", "source", "referee", "benchmark"] as const;
export const ENGAGEMENT = ["retained", "contingent"] as const;

export interface Vocabulary {
  stages: readonly string[];
  engagementTypes: readonly string[];
  relationshipLevels: readonly string[];
  labels: Record<string, string>;
}
export const DEFAULT_VOCABULARY: Vocabulary = { stages: STAGES, engagementTypes: ENGAGEMENT, relationshipLevels: [], labels: {} };

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]).map((x) => x.trim()) : undefined;

/** The deployment's words, or the defaults where it said nothing. An empty list means "use the default". */
export function vocabularyFrom(cfg: Record<string, unknown> | undefined): Vocabulary {
  const labels = cfg?.["labels"];
  return {
    stages: strings(cfg?.["stages"]) ?? STAGES,
    engagementTypes: strings(cfg?.["engagementTypes"]) ?? ENGAGEMENT,
    relationshipLevels: strings(cfg?.["relationshipLevels"]) ?? [],
    labels: labels && typeof labels === "object" ? Object.fromEntries(Object.entries(labels as Record<string, unknown>).filter(([, v]) => typeof v === "string") as [string, string][]) : {},
  };
}
/** The terminal stage is the last one — "Placed" for a recruiter, "Delivered" for a consultant. */
export const terminalStage = (v: Vocabulary): string => v.stages[v.stages.length - 1] ?? "";
export const COMPANY_STATUS = ["prospect", "client"] as const;
export const ACTIVITY_TYPE = ["call", "email", "meeting", "note", "stage_move"] as const;
export const LEGAL_BASIS = ["legitimate_interest", "consent", "contract", "legal_obligation"] as const;
export const OUTCOME_STATUS = ["active", "unsuccessful", "placed", "talent_pool", "withdrawn"] as const;

/** GDPR block — embedded in a person card. Retention is a COMPUTED, justified date, never a
 *  constant; do_not_contact is a suppression flag distinct from consent-withdrawal and erasure. */
export interface Gdpr {
  legal_basis: (typeof LEGAL_BASIS)[number];
  legal_basis_purpose?: string;
  consent_given?: boolean;
  consent_date?: string;
  consent_expiry?: string;
  source_of_data: string; // candidate_direct | referral | linkedin | client | ...
  privacy_notice_sent?: boolean;
  outcome_status: (typeof OUTCOME_STATUS)[number];
  last_contact_date: string; // retention is measured from last activity (CNIL)
  delete_after: string; // the hard date the tracker scans
  retention_review?: boolean;
  do_not_contact?: boolean;
  dnc_reason?: "candidate_request" | "off_limits" | "withdrawn" | "erased";
  dnc_date?: string;
}

export interface Person {
  id: string;
  first_name: string;
  last_name: string;
  preferred_name?: string;
  emails: string[];
  phones: string[];
  linkedin_url?: string;
  location_city?: string;
  country?: string;
  current_title?: string;
  current_company_id?: string; // → Company
  seniority?: string;
  functional_area?: string;
  industry?: string;
  skills: string[];
  desired_role?: string;
  comp_expectation?: number;
  comp_currency?: string;
  relocation?: boolean;
  reports_to_id?: string; // → Person
  referred_by_id?: string; // → Person
  status: (typeof PERSON_STATUS)[number];
  relationship?: string; // the deployment's relationshipLevels, when it has any
  rating?: number; // 1..5
  tags: string[];
  gdpr: Gdpr;
  created: string;
  updated: string;
}

export interface Company {
  id: string;
  name: string;
  industry?: string;
  location?: string;
  website?: string;
  status: (typeof COMPANY_STATUS)[number];
  parent_company_id?: string;
  off_limits?: boolean;
  off_limits_until?: string;
  created: string;
  updated: string;
}

export interface Assignment {
  id: string;
  ref: string;
  role_title: string;
  client_company_id: string; // → Company
  client_contact_ids: string[]; // → Person
  engagement_type: string; // the deployment's engagementTypes (default: retained | contingent)
  fee?: number;
  fee_currency?: string;
  probability?: number; // 0..100
  status: string; // own picklist (open / on_hold / closed / won / lost ...)
  spec?: string;
  target_company_ids: string[]; // → Company (the market map)
  headcount?: number;
  opened: string;
  closed_date?: string;
}

/** The spine: one person's state on one mandate. STAGE lives here. */
export interface Candidacy {
  id: string;
  person_id: string; // → Person
  assignment_id: string; // → Assignment
  role_on_mandate: (typeof ROLE_ON_MANDATE)[number];
  stage: string; // the deployment's stages (default: STAGES)
  sub_status?: string;
  tier?: "Gold" | "Silver" | "Bronze";
  source?: string; // search | referral | inbound
  client_feedback?: string;
  next_action_date?: string; // what was promised, and when
  last_activity_at?: string; // for "gone cold"
  disqualify_reason?: string; // terminal Rejected/Withdrawn = a flag, not a stage
  created: string;
  updated: string;
}

/** Polymorphic log + follow-ups in one table. An agreement ("promised X by Friday") is an
 *  activity with a follow_up_date — no separate task table. */
export interface Activity {
  id: string;
  type: (typeof ACTIVITY_TYPE)[number];
  body: string;
  date: string;
  author?: string;
  parent_type: "person" | "company" | "assignment" | "candidacy";
  parent_id: string;
  follow_up_date?: string;
  done?: boolean;
}

export interface CrmStore {
  people: Person[];
  companies: Company[];
  assignments: Assignment[];
  candidacies: Candidacy[];
  activities: Activity[];
}

// ---- validators: required fields + enum membership. Return collected errors, never throw. ----
export type Valid = { ok: boolean; errors: string[] };

const req = (errs: string[], obj: Record<string, unknown>, keys: string[], where: string) => {
  for (const k of keys) if (obj[k] === undefined || obj[k] === null || obj[k] === "") errs.push(`${where}: missing ${k}`);
};
const enun = (errs: string[], v: unknown, allowed: readonly string[], where: string) => {
  if (v !== undefined && !allowed.includes(v as string)) errs.push(`${where}: "${String(v)}" not in {${allowed.join("|")}}`);
};

export function validatePerson(p: Partial<Person>, v: Vocabulary = DEFAULT_VOCABULARY): Valid {
  const e: string[] = [];
  req(e, p as Record<string, unknown>, ["id", "first_name", "last_name", "status", "gdpr"], "person");
  enun(e, p.status, PERSON_STATUS, "person.status");
  if (v.relationshipLevels.length) enun(e, p.relationship, v.relationshipLevels, "person.relationship");
  if (p.gdpr) {
    req(e, p.gdpr as unknown as Record<string, unknown>, ["legal_basis", "source_of_data", "outcome_status", "last_contact_date", "delete_after"], "person.gdpr");
    enun(e, p.gdpr.legal_basis, LEGAL_BASIS, "person.gdpr.legal_basis");
    enun(e, p.gdpr.outcome_status, OUTCOME_STATUS, "person.gdpr.outcome_status");
  }
  return { ok: e.length === 0, errors: e };
}

export function validateCandidacy(c: Partial<Candidacy>, v: Vocabulary = DEFAULT_VOCABULARY): Valid {
  const e: string[] = [];
  req(e, c as Record<string, unknown>, ["id", "person_id", "assignment_id", "role_on_mandate", "stage"], "candidacy");
  enun(e, c.stage, v.stages, "candidacy.stage");
  enun(e, c.role_on_mandate, ROLE_ON_MANDATE, "candidacy.role_on_mandate");
  return { ok: e.length === 0, errors: e };
}

export function validateActivity(a: Partial<Activity>): Valid {
  const e: string[] = [];
  req(e, a as Record<string, unknown>, ["id", "type", "body", "date", "parent_type", "parent_id"], "activity");
  enun(e, a.type, ACTIVITY_TYPE, "activity.type");
  enun(e, a.parent_type, ["person", "company", "assignment", "candidacy"], "activity.parent_type");
  return { ok: e.length === 0, errors: e };
}

export function validateCompany(c: Partial<Company>): Valid {
  const e: string[] = [];
  req(e, c as Record<string, unknown>, ["id", "name", "status"], "company");
  enun(e, c.status, COMPANY_STATUS, "company.status");
  return { ok: e.length === 0, errors: e };
}

export function validateAssignment(a: Partial<Assignment>, v: Vocabulary = DEFAULT_VOCABULARY): Valid {
  const e: string[] = [];
  req(e, a as Record<string, unknown>, ["id", "ref", "role_title", "client_company_id", "engagement_type", "status"], "assignment");
  enun(e, a.engagement_type, v.engagementTypes, "assignment.engagement_type");
  return { ok: e.length === 0, errors: e };
}

/** Validate a whole store; returns every problem found (used by the seed + tests). */
export function validateStore(s: CrmStore, v: Vocabulary = DEFAULT_VOCABULARY): Valid {
  const e: string[] = [];
  s.people.forEach((p) => e.push(...validatePerson(p, v).errors));
  s.companies.forEach((c) => e.push(...validateCompany(c).errors));
  s.assignments.forEach((a) => e.push(...validateAssignment(a, v).errors));
  s.candidacies.forEach((c) => e.push(...validateCandidacy(c, v).errors));
  s.activities.forEach((a) => e.push(...validateActivity(a).errors));
  // referential integrity — the view joins on these
  const pid = new Set(s.people.map((p) => p.id));
  const aid = new Set(s.assignments.map((a) => a.id));
  s.candidacies.forEach((c) => {
    if (!pid.has(c.person_id)) e.push(`candidacy ${c.id}: person_id ${c.person_id} not found`);
    if (!aid.has(c.assignment_id)) e.push(`candidacy ${c.id}: assignment_id ${c.assignment_id} not found`);
  });
  return { ok: e.length === 0, errors: e };
}
