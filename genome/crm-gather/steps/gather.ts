// The IMPURE half: read the JSON card store (projections on disk) into one plain CrmState the
// view renders. Read-only — the crm-view never writes a card (edits, later, go back through the
// bus like a Telegram message). Unknown is first-class: a missing join answers with a fallback
// label, never a crash.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Person, Company, Assignment, Candidacy, Activity, CrmStore } from "./schema.js";
import { DEFAULT_VOCABULARY, terminalStage, type Vocabulary } from "./schema.js";

export interface GatherOptions {
  dataDir: string;
  coldDays?: number; // no activity for this long, while in an active stage → "cold"
  retentionHorizonDays?: number; // delete_after within this window → surface it
  nowMs?: number; // injectable clock for tests
  /** the deployment's words; defaults to a recruiter's */
  vocabulary?: Vocabulary;
}

// The shapes this produces are the CONTRACT with crm-view, and they live in contracts/crm.ts — one
// file, because the two halves were split for cost and not to let their shapes drift. Re-exported here
// so nothing downstream in this cell has to know where they came from.
export type { CandidacyView, FollowupView, RetentionView, AssignmentView, CrmState } from "../../../contracts/crm.js";
import type { AssignmentView, CandidacyView, CrmState, FollowupView, RetentionView } from "../../../contracts/crm.js";

function readDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T);
}
function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

export function readStore(dataDir: string): CrmStore {
  return {
    people: readDir<Person>(join(dataDir, "person")),
    companies: readDir<Company>(join(dataDir, "company")),
    assignments: readDir<Assignment>(join(dataDir, "assignment")),
    candidacies: readJson<Candidacy[]>(join(dataDir, "candidacies.json"), []),
    activities: readJson<Activity[]>(join(dataDir, "activities.json"), []),
  };
}

const DAY = 86_400_000;
const daysBetween = (aIso: string, nowMs: number) => Math.floor((nowMs - Date.parse(aIso)) / DAY);

export function gather(o: GatherOptions): CrmState {
  const now = o.nowMs ?? Date.now();
  const coldDays = o.coldDays ?? 14;
  const horizon = o.retentionHorizonDays ?? 60;
  const s = readStore(o.dataDir);
  const vocab = o.vocabulary ?? DEFAULT_VOCABULARY;
  const terminal = terminalStage(vocab);

  const personById = new Map(s.people.map((p) => [p.id, p]));
  const companyById = new Map(s.companies.map((c) => [c.id, c]));
  const asgById = new Map(s.assignments.map((a) => [a.id, a]));
  const pname = (id: string) => {
    const p = personById.get(id);
    return p ? `${p.first_name} ${p.last_name}` : id;
  };
  const cname = (companyId?: string) => (companyId ? companyById.get(companyId)?.name ?? companyId : "—");

  const candidacies: CandidacyView[] = s.candidacies.map((c) => {
    const p = personById.get(c.person_id);
    const a = asgById.get(c.assignment_id);
    const placed = c.stage === terminal;
    const active = !placed && !c.disqualify_reason;
    const cold = active && c.last_activity_at ? daysBetween(c.last_activity_at, now) : null;
    const overdue = c.next_action_date ? daysBetween(c.next_action_date, now) : null;
    return {
      id: c.id,
      personId: c.person_id,
      personName: pname(c.person_id),
      currentTitle: p?.current_title ?? "",
      assignmentId: c.assignment_id,
      assignmentRef: a?.ref ?? c.assignment_id,
      roleTitle: a?.role_title ?? "",
      clientName: cname(a?.client_company_id),
      stage: c.stage,
      // an optional field is ABSENT when it has no value — with exactOptionalPropertyTypes, writing
      // `undefined` into it is a different thing and the contract refuses it
      ...(c.tier !== undefined ? { tier: c.tier } : {}),
      role: c.role_on_mandate,
      ...(c.next_action_date !== undefined ? { nextActionDate: c.next_action_date } : {}),
      ...(c.last_activity_at !== undefined ? { lastActivityAt: c.last_activity_at } : {}),
      ...(c.disqualify_reason !== undefined ? { disqualified: c.disqualify_reason } : {}),
      coldDays: cold !== null && cold >= coldDays ? cold : null,
      overdueDays: overdue !== null && overdue > 0 ? overdue : null,
      placed,
    };
  });

  const board = vocab.stages.map((stage) => ({
    stage,
    items: candidacies.filter((c) => c.stage === stage && !c.disqualified),
  }));

  const activityContext = (a: Activity): string => {
    if (a.parent_type === "candidacy") return candidacies.find((c) => c.id === a.parent_id)?.personName ?? a.parent_id;
    if (a.parent_type === "person") return pname(a.parent_id);
    if (a.parent_type === "assignment") return asgById.get(a.parent_id)?.ref ?? a.parent_id;
    if (a.parent_type === "company") return cname(a.parent_id);
    return a.parent_id;
  };

  const followups: FollowupView[] = s.activities
    .filter((a) => a.follow_up_date && !a.done)
    .map((a) => ({
      activityId: a.id,
      body: a.body,
      type: a.type,
      dueDate: a.follow_up_date!,
      overdueDays: daysBetween(a.follow_up_date!, now),
      parentType: a.parent_type,
      parentId: a.parent_id,
      contextName: activityContext(a),
    }))
    .sort((x, y) => y.overdueDays - x.overdueDays);

  const cold = candidacies.filter((c) => c.coldDays !== null).sort((x, y) => (y.coldDays ?? 0) - (x.coldDays ?? 0));

  const retention: RetentionView[] = s.people
    // a card without the block has no date to forget it by, and it must not stop the board of everybody else
    .filter((p) => Boolean(p.gdpr))
    .map((p) => ({ p, daysLeft: daysBetween(p.gdpr.delete_after, now) * -1 }))
    // GDPR-attention panel: retention horizon reached, flagged for review, or suppressed (DNC)
    .filter(({ p, daysLeft }) => p.gdpr.retention_review || p.gdpr.do_not_contact || daysLeft <= horizon)
    .map(({ p, daysLeft }) => ({
      personId: p.id,
      personName: `${p.first_name} ${p.last_name}`,
      outcome: p.gdpr.outcome_status,
      lastContact: p.gdpr.last_contact_date,
      deleteAfter: p.gdpr.delete_after,
      daysLeft,
      review: !!p.gdpr.retention_review,
      doNotContact: !!p.gdpr.do_not_contact,
    }))
    .sort((x, y) => x.daysLeft - y.daysLeft);

  const assignments: AssignmentView[] = s.assignments.map((a) => ({
    id: a.id,
    ref: a.ref,
    roleTitle: a.role_title,
    clientName: cname(a.client_company_id),
    engagement: a.engagement_type,
    status: a.status,
    ...(a.probability !== undefined ? { probability: a.probability } : {}),
    ...(a.fee !== undefined ? { fee: a.fee } : {}),
    ...(a.fee_currency !== undefined ? { feeCurrency: a.fee_currency } : {}),
    active: candidacies.filter((c) => c.assignmentId === a.id && !c.placed && !c.disqualified).length,
  }));

  return {
    generatedAt: new Date(now).toISOString(),
    counts: {
      people: s.people.length,
      companies: s.companies.length,
      assignments: s.assignments.length,
      activeCandidacies: candidacies.filter((c) => !c.placed && !c.disqualified).length,
      placed: candidacies.filter((c) => c.placed).length,
      followupsDue: followups.filter((f) => f.overdueDays >= 0).length,
      cold: cold.length,
      retention: retention.length,
    },
    stages: [...vocab.stages],
    vocabulary: { stages: [...vocab.stages], engagementTypes: [...vocab.engagementTypes], relationshipLevels: [...vocab.relationshipLevels], labels: vocab.labels },
    candidacies,
    board,
    followups,
    cold,
    retention,
    assignments,
    people: s.people,
    companies: s.companies,
    activities: s.activities,
  };
}
