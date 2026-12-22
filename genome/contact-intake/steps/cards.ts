// The pure half: the model's claim + the store as it is → the store as it should be, plus what changed.
//
// Nothing here touches the disk or the wire. `record-step.ts` reads, calls `apply`, and writes what comes
// back — so every rule about matching, ids and validation can be argued with in a test that has no
// filesystem and no model.
//
// MATCHING BEFORE INVENTING. A person is the same person when an e-mail matches, else when the normalised
// full name matches. An organisation is the same when its normalised name matches. A new one gets a stable
// slug id; a collision gets a numeric suffix. The model was shown the existing names for exactly this reason,
// and record still does not trust it to have matched — it matches again, in code.
//
// EVIDENCE-WINS ON STRUCTURE. Every stage, type and relationship level is checked against the deployment's
// vocabulary. A value outside it is not rounded to the nearest one: the whole claim is refused with the list,
// and the owner is asked. A card written with a stage the board cannot show is a card that disappears.
import type { Activity, Candidacy, Company, Gdpr, Person } from "../../../contracts/crm.js";
import type { Vocabulary } from "./brief-step.js";
import { ACTIVITY_TYPES } from "./brief-step.js";
import type { Assignment, Store } from "./store.js";

export interface ClaimPerson { name: string; title?: string | null; organisation?: string | null; email?: string | null; relationship?: string | null }
export interface Claim {
  understood: boolean;
  people: ClaimPerson[];
  opportunity?: { title: string; type: string; stage: string; person?: string | null } | null;
  activity?: { type: string; body: string; date?: string | null; follow_up_date?: string | null } | null;
  reply?: string;
  question?: string | null;
}

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
/** A field as text. A model may answer `"title": 5`; a list or an object is not a value and counts as absent. */
const text = (v: unknown): string | null => (typeof v === "string" || typeof v === "number" ? String(v).trim() || null : null);

function personFrom(v: unknown): ClaimPerson[] {
  const p = record(v);
  const name = text(p?.["name"]);
  if (!p || !name) return [];
  const email = text(p["email"]);
  return [{ name, title: text(p["title"]), organisation: text(p["organisation"]), email: email?.includes("@") ? email : null, relationship: text(p["relationship"]) }];
}

/** The model's answer, or undefined when it is not a claim at all. Tolerates prose around the object. */
export function parseClaim(answer: string): Claim | undefined {
  const stripped = answer.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  const body = stripped.startsWith("{") ? stripped : (stripped.match(/\{[\s\S]*\}/) ?? [""])[0];
  if (!body) return undefined;
  try {
    const v = record(JSON.parse(body));
    if (typeof v?.["understood"] !== "boolean") return undefined;
    const opp = record(v["opportunity"]);
    const act = record(v["activity"]);
    // Every field is read as the type the rest of this file relies on: one odd value must not cost the note.
    return {
      understood: v["understood"],
      people: Array.isArray(v["people"]) ? v["people"].flatMap(personFrom) : [],
      opportunity: opp ? { title: text(opp["title"]) ?? "", type: text(opp["type"]) ?? "", stage: text(opp["stage"]) ?? "", person: text(opp["person"]) } : null,
      activity: act ? { type: text(act["type"]) ?? "", body: text(act["body"]) ?? "", date: text(act["date"]), follow_up_date: text(act["follow_up_date"]) } : null,
      reply: text(v["reply"]) ?? "",
      question: text(v["question"]),
    };
  } catch {
    return undefined;
  }
}

export const norm = (s: string): string => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const slug = (s: string): string => norm(s).replace(/\s+/g, "_").slice(0, 40) || "x";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isoOrNull = (v: unknown): string | undefined => (typeof v === "string" && ISO_DATE.test(v) ? v : undefined);

function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return { first: parts[0]!, last: "" };
  return { first: parts.slice(0, -1).join(" "), last: parts.at(-1)! };
}

function freshId(prefix: string, base: string, taken: Set<string>): string {
  let id = `${prefix}_${slug(base)}`;
  for (let n = 2; taken.has(id); n++) id = `${prefix}_${slug(base)}_${n}`;
  taken.add(id);
  return id;
}

export interface ApplyOptions {
  today: string; // YYYY-MM-DD
  vocabulary: Vocabulary;
  retentionDays: number;
  legalBasis: string;
  source: string;
  author?: string;
}

export interface Changes {
  people: Person[];
  companies: Company[];
  assignments: Assignment[];
  candidacies: boolean;
  activities: boolean;
  created: string[];
  updated: string[];
}

export type ApplyResult = { ok: true; store: Store; changes: Changes } | { ok: false; problems: string[] };

const addDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Apply one claim to a store. Returns a NEW store (the input is not mutated) and the list of cards that
 * changed, or the problems that stopped it. All-or-nothing: a claim with one bad field writes nothing.
 */
export function apply(store: Store, claim: Claim, o: ApplyOptions): ApplyResult {
  const problems: string[] = [];
  const v = o.vocabulary;

  if (claim.opportunity) {
    if (!v.stages.includes(claim.opportunity.stage)) problems.push(`stage "${claim.opportunity.stage}" is not one of: ${v.stages.join(" | ")}`);
    if (!v.engagementTypes.includes(claim.opportunity.type)) problems.push(`opportunity type "${claim.opportunity.type}" is not one of: ${v.engagementTypes.join(" | ")}`);
    if (!String(claim.opportunity.title ?? "").trim()) problems.push("the opportunity has no title");
  }
  if (claim.activity && !ACTIVITY_TYPES.includes(claim.activity.type)) problems.push(`activity type "${claim.activity.type}" is not one of: ${ACTIVITY_TYPES.join(" | ")}`);
  if (claim.activity && !String(claim.activity.body ?? "").trim()) problems.push("the activity has no body");
  for (const p of claim.people) {
    if (p.relationship && v.relationshipLevels.length && !v.relationshipLevels.includes(p.relationship)) {
      problems.push(`relationship "${p.relationship}" for ${p.name} is not one of: ${v.relationshipLevels.join(" | ")}`);
    }
  }
  if (claim.people.length === 0 && !claim.opportunity && !claim.activity) problems.push("the claim names no person, no opportunity and no activity — nothing to record");
  if (problems.length) return { ok: false, problems };

  // work on copies — the caller writes only what `changes` names
  const people = store.people.map((p) => ({ ...p }));
  const companies = store.companies.map((c) => ({ ...c }));
  const assignments = store.assignments.map((a) => ({ ...a }));
  const candidacies = store.candidacies.map((c) => ({ ...c }));
  const activities = [...store.activities];
  const changes: Changes = { people: [], companies: [], assignments: [], candidacies: false, activities: false, created: [], updated: [] };
  const taken = new Set([...people.map((p) => p.id), ...companies.map((c) => c.id), ...assignments.map((a) => a.id), ...candidacies.map((c) => c.id), ...activities.map((a) => a.id)]);
  const now = `${o.today}T12:00:00.000Z`;
  const touched = (list: (Person | Company | Assignment)[], card: Person | Company | Assignment) => { if (!list.includes(card)) list.push(card); };

  const findCompany = (name: string): Company | undefined => companies.find((c) => norm(c.name) === norm(name));
  const ensureCompany = (name: string): Company => {
    const found = findCompany(name);
    if (found) return found;
    const c: Company = { id: freshId("co", name, taken), name: name.trim(), status: "prospect", created: now, updated: now };
    companies.push(c);
    touched(changes.companies, c);
    changes.created.push(`organisation ${c.name}`);
    return c;
  };

  const findPerson = (cp: ClaimPerson): Person | undefined => {
    const email = cp.email?.trim().toLowerCase();
    if (email) {
      const byMail = people.find((p) => p.emails.some((e) => e.toLowerCase() === email));
      if (byMail) return byMail;
    }
    return people.find((p) => norm(`${p.first_name} ${p.last_name}`) === norm(cp.name));
  };

  const gdprFor = (): Gdpr => ({
    legal_basis: o.legalBasis,
    source_of_data: o.source,
    outcome_status: "active",
    last_contact_date: o.today,
    delete_after: addDays(o.today, o.retentionDays),
  });

  const resolved: Person[] = [];
  for (const cp of claim.people) {
    let p = findPerson(cp);
    const company = cp.organisation ? ensureCompany(cp.organisation) : undefined;
    if (!p) {
      const { first, last } = splitName(cp.name);
      p = {
        id: freshId("p", cp.name, taken),
        first_name: first,
        last_name: last,
        emails: cp.email ? [cp.email.trim()] : [],
        phones: [],
        skills: [],
        tags: [],
        status: "active",
        gdpr: gdprFor(),
        created: now,
        updated: now,
      };
      people.push(p);
      changes.created.push(`person ${cp.name}`);
    } else {
      changes.updated.push(`person ${p.first_name} ${p.last_name}`.trim());
    }
    if (cp.title) p.current_title = cp.title;
    if (company) p.current_company_id = company.id;
    if (cp.email && !p.emails.some((e) => e.toLowerCase() === cp.email!.toLowerCase())) p.emails.push(cp.email.trim());
    if (cp.relationship) p.relationship = cp.relationship;
    p.gdpr = { ...p.gdpr, last_contact_date: o.today };
    p.updated = now;
    touched(changes.people, p);
    resolved.push(p);
  }

  // the opportunity, and the junction that carries its stage
  let candidacy: Candidacy | undefined;
  if (claim.opportunity) {
    const opp = claim.opportunity;
    const subject = (opp.person ? resolved.find((p) => norm(`${p.first_name} ${p.last_name}`) === norm(opp.person!)) : undefined) ?? resolved[0];
    const client = (subject?.current_company_id ? companies.find((c) => c.id === subject.current_company_id) : undefined) ?? ensureCompany("Independent");
    let a = assignments.find((x) => norm(x.role_title) === norm(opp.title) && x.client_company_id === client.id);
    if (!a) {
      const ref = `${slug(client.name).slice(0, 6).toUpperCase()}-${slug(opp.title).slice(0, 12).toUpperCase()}`;
      a = { id: freshId("as", opp.title, taken), ref, role_title: opp.title.trim(), client_company_id: client.id, client_contact_ids: subject ? [subject.id] : [], engagement_type: opp.type, status: "open", target_company_ids: [], opened: o.today };
      assignments.push(a);
      changes.created.push(`opportunity ${a.role_title}`);
    } else {
      if (subject && !a.client_contact_ids.includes(subject.id)) a.client_contact_ids.push(subject.id);
      changes.updated.push(`opportunity ${a.role_title}`);
    }
    touched(changes.assignments, a);
    if (subject) {
      candidacy = candidacies.find((c) => c.person_id === subject.id && c.assignment_id === a!.id);
      const followUp = isoOrNull(claim.activity?.follow_up_date);
      if (!candidacy) {
        candidacy = { id: freshId("cd", `${subject.id}_${a.id}`, taken), person_id: subject.id, assignment_id: a.id, role_on_mandate: "candidate", stage: opp.stage, source: o.source, last_activity_at: o.today, created: now, updated: now, ...(followUp ? { next_action_date: followUp } : {}) };
        candidacies.push(candidacy);
      } else {
        if (candidacy.stage !== opp.stage) {
          activities.push({ id: freshId("act", `${candidacy.id}_${o.today}_move`, taken), type: "stage_move", body: `${candidacy.stage} → ${opp.stage}`, date: now, parent_type: "candidacy", parent_id: candidacy.id, ...(o.author ? { author: o.author } : {}) });
          changes.activities = true;
          candidacy.stage = opp.stage;
        }
        candidacy.last_activity_at = o.today;
        candidacy.updated = now;
        if (followUp) candidacy.next_action_date = followUp;
      }
      changes.candidacies = true;
    }
  }

  if (claim.activity) {
    const act = claim.activity;
    const parent = candidacy ? { parent_type: "candidacy" as const, parent_id: candidacy.id } : resolved[0] ? { parent_type: "person" as const, parent_id: resolved[0].id } : undefined;
    if (!parent) return { ok: false, problems: ["an activity was described but nobody it happened with was named"] };
    const followUp = isoOrNull(act.follow_up_date);
    activities.push({
      id: freshId("act", `${parent.parent_id}_${o.today}_${act.type}`, taken),
      type: act.type as Activity["type"],
      body: act.body.trim(),
      date: isoOrNull(act.date) ? `${act.date}T12:00:00.000Z` : now,
      ...parent,
      ...(followUp ? { follow_up_date: followUp, done: false } : {}),
      ...(o.author ? { author: o.author } : {}),
    });
    changes.activities = true;
  }

  return { ok: true, store: { people, companies, assignments, candidacies, activities }, changes };
}
