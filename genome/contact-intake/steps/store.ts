// The card store, as this cell sees it: the same files crm-gather reads, opened for WRITING.
//
// This is deliberately a copy of the reading half and not an import of crm-gather's module: a step that
// imports another cell's genome is one cell reaching into another's folder (invariant 2, LAYERS). The two
// agree on the shape through `contracts/crm.ts`, type-only, which is the one place a shape may be shared.
//
// Writes are atomic (tmp + rename), one file per person/company/assignment, and two flat files for the two
// query-hotspots (candidacies, activities) — the layout the data model page fixed on 2026-07-18.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Activity, Assignment, Candidacy, Company, Person } from "../../../contracts/crm.js";

export type { Assignment };

export interface Store {
  people: Person[];
  companies: Company[];
  assignments: Assignment[];
  candidacies: Candidacy[];
  activities: Activity[];
}

function readDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T);
}
function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

export function readStore(dataDir: string): Store {
  return {
    people: readDir<Partial<Person>>(join(dataDir, "person")).map((p) => ({ ...p, emails: p.emails ?? [], tags: p.tags ?? [] }) as Person), // a card made by hand may lack them
    companies: readDir<Company>(join(dataDir, "company")),
    assignments: readDir<Assignment>(join(dataDir, "assignment")),
    candidacies: readJson<Candidacy[]>(join(dataDir, "candidacies.json"), []),
    activities: readJson<Activity[]>(join(dataDir, "activities.json"), []),
  };
}

/** Write one JSON file so that a crash leaves either the old file or the new one, never half of either. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

export const personPath = (dataDir: string, id: string): string => join(dataDir, "person", `${id}.json`);
export const companyPath = (dataDir: string, id: string): string => join(dataDir, "company", `${id}.json`);
export const assignmentPath = (dataDir: string, id: string): string => join(dataDir, "assignment", `${id}.json`);
export const candidaciesPath = (dataDir: string): string => join(dataDir, "candidacies.json");
export const activitiesPath = (dataDir: string): string => join(dataDir, "activities.json");
