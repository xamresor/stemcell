// The pure half: cards + today + thresholds → what needs the owner's attention. No disk, no wire.
//
// Four lists, each a date comparison the deployment parameterised:
//   overdue    a follow-up whose date has passed and is not done; an opportunity whose next action is past
//   stalled    an open opportunity (not terminal, not disqualified) with no activity for `coldDays`
//   quiet      an active person nobody has contacted for `quietDays` (the owner's own "ask the ones who
//              went quiet" — the list exists so that the asking can happen)
//   upcoming   follow-ups and next actions inside the next `upcomingDays`
import type { Store } from "./store.js";

export interface Thresholds { coldDays: number; quietDays: number; upcomingDays: number; terminalStage: string }

export interface Item { kind: "followup" | "next_action" | "stalled" | "quiet" | "upcoming"; id: string; who: string; what: string; date?: string; days: number }
export interface Flags { overdue: Item[]; stalled: Item[]; quiet: Item[]; upcoming: Item[]; counts: { overdue: number; stalled: number; quiet: number; upcoming: number; people: number; open: number } }

const DAY = 86_400_000;
const dayOf = (iso: string): number => Math.floor(Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso) / DAY);

export function flags(s: Store, todayIso: string, t: Thresholds): Flags {
  const today = dayOf(todayIso);
  const person = new Map(s.people.map((p) => [p.id, p]));
  const asg = new Map(s.assignments.map((a) => [a.id, a]));
  const company = new Map(s.companies.map((c) => [c.id, c.name]));
  const cand = new Map(s.candidacies.map((c) => [c.id, c]));
  const name = (id: string): string => { const p = person.get(id); return p ? `${p.first_name} ${p.last_name}`.trim() : id; };
  const whoOf = (parentType: string, parentId: string): string => {
    if (parentType === "person") return name(parentId);
    if (parentType === "candidacy") { const c = cand.get(parentId); return c ? name(c.person_id) : parentId; }
    if (parentType === "assignment") return asg.get(parentId)?.role_title ?? parentId;
    if (parentType === "company") return company.get(parentId) ?? parentId;
    return parentId;
  };

  const overdue: Item[] = [];
  const upcoming: Item[] = [];
  for (const a of s.activities) {
    if (!a.follow_up_date || a.done) continue;
    const d = dayOf(a.follow_up_date) - today;
    const item: Item = { kind: "followup", id: a.id, who: whoOf(a.parent_type, a.parent_id), what: a.body, date: a.follow_up_date, days: Math.abs(d) };
    if (d < 0) overdue.push(item);
    else if (d <= t.upcomingDays) upcoming.push({ ...item, kind: "upcoming", days: d });
  }

  const stalled: Item[] = [];
  let open = 0;
  for (const c of s.candidacies) {
    if (c.stage === t.terminalStage || c.disqualify_reason) continue;
    open++;
    const a = asg.get(c.assignment_id);
    const what = `${a?.role_title ?? c.assignment_id} · ${c.stage}`;
    if (c.next_action_date) {
      const d = dayOf(c.next_action_date) - today;
      // a follow-up activity on the same junction with the same date is the same promise — do not list it twice
      const dup = overdue.some((o) => o.kind === "followup" && o.who === name(c.person_id) && o.date === c.next_action_date) || upcoming.some((o) => o.who === name(c.person_id) && o.date === c.next_action_date);
      if (!dup) {
        if (d < 0) overdue.push({ kind: "next_action", id: c.id, who: name(c.person_id), what, date: c.next_action_date, days: -d });
        else if (d <= t.upcomingDays) upcoming.push({ kind: "upcoming", id: c.id, who: name(c.person_id), what, date: c.next_action_date, days: d });
      }
    }
    const last = c.last_activity_at ?? c.updated;
    const idle = today - dayOf(last);
    if (idle >= t.coldDays) stalled.push({ kind: "stalled", id: c.id, who: name(c.person_id), what, date: last.slice(0, 10), days: idle });
  }

  const quiet: Item[] = [];
  for (const p of s.people) {
    if (p.status !== "active" || p.gdpr?.do_not_contact) continue;
    const last = p.gdpr?.last_contact_date;
    if (!last) continue;
    const idle = today - dayOf(last);
    if (idle >= t.quietDays) quiet.push({ kind: "quiet", id: p.id, who: `${p.first_name} ${p.last_name}`.trim(), what: [p.current_title, p.current_company_id ? company.get(p.current_company_id) : undefined].filter(Boolean).join(" · ") || "—", date: last, days: idle });
  }

  const byDays = (a: Item, b: Item) => b.days - a.days;
  overdue.sort(byDays); stalled.sort(byDays); quiet.sort(byDays); upcoming.sort((a, b) => a.days - b.days);
  return { overdue, stalled, quiet, upcoming, counts: { overdue: overdue.length, stalled: stalled.length, quiet: quiet.length, upcoming: upcoming.length, people: s.people.length, open } };
}

/** A note can be pages long; the message needs enough of it to know which promise this is. The card has the rest. */
const clip = (s: string, max = 160): string => { const one = s.replace(/\s+/g, " ").trim(); return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`; };

/** One message a person can act on from a phone. `max` per list; the rest is counted, never dropped silently. */
export function render(f: Flags, max: number, todayIso: string): string {
  const line = (i: Item): string => {
    switch (i.kind) {
      case "followup": return `• ${i.who} — "${clip(i.what)}" was due ${i.date} (${i.days}d ago)`;
      case "next_action": return `• ${i.who} — ${clip(i.what)}, next action was ${i.date} (${i.days}d ago)`;
      case "stalled": return `• ${i.who} — ${clip(i.what)}, nothing since ${i.date} (${i.days}d)`;
      case "quiet": return `• ${i.who} — ${clip(i.what)}, last contact ${i.date} (${i.days}d)`;
      case "upcoming": return `• ${i.days === 0 ? "today" : `in ${i.days}d`} · ${i.who} — ${clip(i.what)}${i.date ? ` (${i.date})` : ""}`;
    }
  };
  const block = (title: string, items: Item[]): string[] => {
    if (!items.length) return [];
    const shown = items.slice(0, max).map(line);
    const more = items.length > max ? [`  … and ${items.length - max} more`] : [];
    return [title, ...shown, ...more, ""];
  };
  const body = [
    ...block(`⏰ Overdue (${f.overdue.length})`, f.overdue),
    ...block(`🧊 Stalled opportunities (${f.stalled.length})`, f.stalled),
    ...block(`🤫 Gone quiet (${f.quiet.length})`, f.quiet),
    ...block(`📅 Coming up (${f.upcoming.length})`, f.upcoming),
  ];
  if (!body.length) return `Contact book · ${todayIso}\nAll clear: nothing overdue, nothing stalled, nobody gone quiet. ${f.counts.open} open, ${f.counts.people} people.`;
  return [`Contact book · ${todayIso} · ${f.counts.open} open · ${f.counts.people} people`, "", ...body].join("\n").trimEnd();
}
