// The CRM state as it travels — the one shape two cells agree on.
//
// `crm-gather` reads a card store off disk and produces this; `crm-view` receives it and draws it. They
// were one cell until 2026-08-02, and the cut is LAYERS R8: reading somebody's картотека is a worker's
// job whose cost grows with their data, and drawing a page is a storefront's, whose cost does not.
// Every page reload used to re-read the whole store.
//
// WHY THIS FILE IS NOT IN EITHER GENOME. It is a contract between them, and a contract that lives inside
// one party is that party's opinion. It sits beside `envelope.schema.json` for the same reason, and it
// is deliberately TYPE-ONLY: both sides `import type`, so nothing is emitted and no code crosses a
// genome boundary (invariant 2). What actually travels is JSON on the wire.
//
// The alternative — each cell restating the shape — is what a JSON schema is for, and it would be
// defensible. One file is chosen instead because the two halves were split for cost, not to let their
// shapes drift, and two copies of a shape are two copies that can disagree.
//
// The closed vocabularies (stages, legal bases, outcome statuses) are widened to `string` here on
// purpose. Enforcing them is VALIDATION, it happens where the cards are read, and it lives in
// `genome/crm-gather/steps/schema.ts` with the functions that do it. A type that narrows on the drawing
// side would only be claiming a guarantee this file cannot make about JSON off a wire.

/** GDPR block — embedded in a person card. Retention is a COMPUTED, justified date, never a
 *  constant; do_not_contact is a suppression flag distinct from consent-withdrawal and erasure. */
export interface Gdpr {
  legal_basis: string;
  legal_basis_purpose?: string;
  consent_given?: boolean;
  consent_date?: string;
  consent_expiry?: string;
  source_of_data: string; // candidate_direct | referral | linkedin | client | ...
  privacy_notice_sent?: boolean;
  outcome_status: string;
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
  status: string;
  /** where this person stands with the OWNER, in the deployment's own vocabulary (`relationshipLevels`).
   *  Not a pipeline stage: a stage is per opportunity and lives on the junction; this is per person. */
  relationship?: string;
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
  status: string;
  parent_company_id?: string;
  off_limits?: boolean;
  off_limits_until?: string;
  created: string;
  updated: string;
}
/** A piece of work for a client — a mandate for a recruiter, an opportunity (talk, training, project) for a
 *  consultant. `engagement_type` is the deployment's vocabulary. */
export interface Assignment {
  id: string;
  ref: string;
  role_title: string;
  client_company_id: string;
  client_contact_ids: string[];
  engagement_type: string;
  fee?: number;
  fee_currency?: string;
  probability?: number;
  status: string;
  spec?: string;
  target_company_ids: string[];
  headcount?: number;
  opened: string;
  closed_date?: string;
}

/** THE SPINE: one person's state on one piece of work. The stage lives here and nowhere else. */
export interface Candidacy {
  id: string;
  person_id: string;
  assignment_id: string;
  role_on_mandate: string;
  stage: string;
  sub_status?: string;
  tier?: string;
  source?: string;
  client_feedback?: string;
  next_action_date?: string;
  last_activity_at?: string;
  disqualify_reason?: string;
  created: string;
  updated: string;
}

/** Polymorphic log + follow-ups in one table. An agreement ("promised X by Friday") is an
 *  activity with a follow_up_date — no separate task table. */
export interface Activity {
  id: string;
  type: string;
  body: string;
  date: string;
  author?: string;
  parent_type: "person" | "company" | "assignment" | "candidacy";
  parent_id: string;
  follow_up_date?: string;
  done?: boolean;
}

export interface CandidacyView {
  id: string;
  personId: string;
  personName: string;
  currentTitle: string;
  assignmentId: string;
  assignmentRef: string;
  roleTitle: string;
  clientName: string;
  stage: string;
  tier?: string;
  role: string;
  nextActionDate?: string;
  lastActivityAt?: string;
  disqualified?: string;
  coldDays: number | null;
  overdueDays: number | null; // next_action_date in the past → how many days
  placed: boolean;
}

export interface FollowupView {
  activityId: string;
  body: string;
  type: string;
  dueDate: string;
  overdueDays: number; // >0 overdue, 0 today, <0 upcoming
  parentType: string;
  parentId: string;
  contextName: string;
}

export interface RetentionView {
  personId: string;
  personName: string;
  outcome: string;
  lastContact: string;
  deleteAfter: string;
  daysLeft: number;
  review: boolean;
  doNotContact: boolean;
}

export interface AssignmentView {
  id: string;
  ref: string;
  roleTitle: string;
  clientName: string;
  engagement: string;
  status: string;
  probability?: number;
  fee?: number;
  feeCurrency?: string;
  active: number; // live candidacies (not placed/disqualified)
}

/**
 * The words a deployment uses. A recruiter's картотека says "mandate" and "candidate"; a consultant's says
 * "opportunity" and "contact". The FILES are the same and the rule is the same — the stage lives on the
 * junction, never on the person — only the vocabulary differs, and vocabulary is configuration, not code.
 * Every key is optional: a label that is not given is drawn in the cartridge's default language.
 */
export interface CrmVocabulary {
  /** the pipeline stages, in order; the LAST one is terminal ("Placed", "Delivered") */
  stages: string[];
  /** what kind of work an assignment is (retained | contingent · speaking | consulting | …) */
  engagementTypes: string[];
  /** per-person relationship levels, ordered (Acknowledge → … → Enlist), or empty when unused */
  relationshipLevels: string[];
  /** UI words: person, assignment, candidacy, client, tab names … */
  labels: Record<string, string>;
}

export interface CrmState {
  generatedAt: string;
  counts: { people: number; companies: number; assignments: number; activeCandidacies: number; placed: number; followupsDue: number; cold: number; retention: number };
  stages: string[];
  /** the deployment's words, carried with the state so the storefront needs no config of its own */
  vocabulary?: CrmVocabulary;
  candidacies: CandidacyView[];
  board: { stage: string; items: CandidacyView[] }[];
  followups: FollowupView[];
  cold: CandidacyView[];
  retention: RetentionView[];
  assignments: AssignmentView[];
  people: Person[];
  companies: Company[];
  activities: Activity[];
}

