// step "collect" — the week's facts, computed. Every number the digest may state is born here, in code.
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readStore, type Store } from "./store.js";

const DEFAULT_STAGES = ["Sourced", "Contacted", "Screening", "Submitted to Client", "Interview", "Offer", "Placed"];
const DAY = 86_400_000;
const dayOf = (iso: string): number => Math.floor(Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso) / DAY);

export interface WeekFacts {
  since: string;
  today: string;
  newPeople: string[];
  newOrganisations: string[];
  newOpportunities: string[];
  moves: string[];
  activities: number;
  overdue: string[];
  quiet: string[];
  open: number;
  people: number;
  headline: string;
  factsText: string;
  namesText: string;
  /** every name the digest may use, lowercased, for the verifier */
  allowedNames: string[];
  counts: { newPeople: number; newOpportunities: number; moves: number; overdue: number; quiet: number };
  hasAny: number;
}

export function weekFacts(s: Store, todayIso: string, o: { windowDays: number; quietDays: number; terminalStage: string }): WeekFacts {
  const today = dayOf(todayIso);
  const since = today - o.windowDays;
  const sinceIso = new Date(since * DAY).toISOString().slice(0, 10);
  const inWeek = (iso: string | undefined): boolean => !!iso && dayOf(iso) > since && dayOf(iso) <= today;
  const person = new Map(s.people.map((p) => [p.id, `${p.first_name} ${p.last_name}`.trim()]));
  const company = new Map(s.companies.map((c) => [c.id, c.name]));
  const asg = new Map(s.assignments.map((a) => [a.id, a]));
  const cand = new Map(s.candidacies.map((c) => [c.id, c]));

  const newPeople = s.people.filter((p) => inWeek(p.created)).map((p) => `${person.get(p.id)}${p.current_title ? `, ${p.current_title}` : ""}${p.current_company_id ? ` (${company.get(p.current_company_id) ?? ""})` : ""}`);
  const newOrganisations = s.companies.filter((c) => inWeek(c.created)).map((c) => c.name);
  const newOpportunities = s.assignments.filter((a) => inWeek(a.opened)).map((a) => `${a.role_title} — ${company.get(a.client_company_id) ?? "?"} (${a.engagement_type})`);
  const moves = s.activities
    .filter((a) => a.type === "stage_move" && inWeek(a.date))
    .map((a) => { const c = cand.get(a.parent_id); return `${c ? person.get(c.person_id) : "?"} — ${c ? asg.get(c.assignment_id)?.role_title ?? "" : ""}: ${a.body}`; });
  const activities = s.activities.filter((a) => a.type !== "stage_move" && inWeek(a.date)).length;
  const whoOf = (t: string, id: string): string => (t === "person" ? person.get(id) : t === "candidacy" ? person.get(cand.get(id)?.person_id ?? "") : t === "company" ? company.get(id) : asg.get(id)?.role_title) ?? id;
  const overdue = s.activities
    .filter((a) => a.follow_up_date && !a.done && dayOf(a.follow_up_date) < today)
    .sort((a, b) => dayOf(a.follow_up_date!) - dayOf(b.follow_up_date!))
    .map((a) => `${whoOf(a.parent_type, a.parent_id)} — "${a.body}", due ${a.follow_up_date} (${today - dayOf(a.follow_up_date!)}d overdue)`);
  const quiet = s.people
    .filter((p) => p.status === "active" && !p.gdpr?.do_not_contact && p.gdpr?.last_contact_date && today - dayOf(p.gdpr.last_contact_date) >= o.quietDays)
    .map((p) => `${person.get(p.id)} — last contact ${p.gdpr.last_contact_date}`);
  const open = s.candidacies.filter((c) => c.stage !== o.terminalStage && !c.disqualify_reason).length;

  const counts = { newPeople: newPeople.length, newOpportunities: newOpportunities.length, moves: moves.length, overdue: overdue.length, quiet: quiet.length };
  const headline = [
    `new people: ${counts.newPeople}`,
    `new opportunities: ${counts.newOpportunities}`,
    `stage moves: ${counts.moves}`,
    `overdue promises: ${counts.overdue}`,
    `gone quiet: ${counts.quiet}`,
    `open opportunities: ${open} · people in the book: ${s.people.length}`,
  ].join("\n");
  const list = (title: string, items: string[]) => `${title}:\n${items.length ? items.map((i) => `- ${i}`).join("\n") : "- none"}`;
  const factsText = [
    list("new people", newPeople),
    list("new organisations", newOrganisations),
    list("new opportunities", newOpportunities),
    list("stage moves", moves),
    `other activities logged this week: ${activities}`,
    list("overdue promises", overdue),
    list("gone quiet", quiet),
  ].join("\n\n");
  const names = [...person.values(), ...company.values()].filter(Boolean);
  const namesText = names.length ? names.map((n) => `- ${n}`).join("\n") : "- (the book is empty)";
  const hasAny = counts.newPeople + counts.newOpportunities + counts.moves + counts.overdue + counts.quiet + activities;
  return { since: sinceIso, today: todayIso, newPeople, newOrganisations, newOpportunities, moves, activities, overdue, quiet, open, people: s.people.length, headline, factsText, namesText, allowedNames: names.map((n) => n.toLowerCase()), counts, hasAny };
}

/** The calendar day of a moment on this organism's clock (`timezone` in config/organism.json), not on UTC's. */
export const localDay = (ms: number, timeZone: unknown): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: String(timeZone ?? "UTC"), year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

export default async function collectStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config;
  const declared = String(cfg["dataDir"] ?? "").trim();
  if (!declared) return { output: null, needsHuman: "this instance has not said where the картотека lives: set `dataDir` in out/config/cells/weekly-digest.json" };
  const dataDir = isAbsolute(declared) ? declared : join(ctx.paths.cellRoot, declared);
  const stages = Array.isArray(cfg["stages"]) && (cfg["stages"] as unknown[]).length ? (cfg["stages"] as string[]) : DEFAULT_STAGES;
  // The occasion may name its day (a replay, a test, a catch-up run); otherwise the wall clock.
  const asked = String(ctx.input["today"] ?? "");
  const today = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : localDay(Date.now(), cfg["timezone"]);
  return { output: weekFacts(readStore(dataDir), today, { windowDays: Number(cfg["windowDays"] ?? 7), quietDays: Number(cfg["quietDays"] ?? 90), terminalStage: stages[stages.length - 1] ?? "" }) };
}
