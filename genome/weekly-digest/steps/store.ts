// The card store, read-only. A copy of the reading half rather than an import of another cell's module: a
// step that imports another genome is one cell inside another's folder (invariant 2). The SHAPE is shared
// through contracts/crm.ts, type-only, which is the one place a shape may be.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Activity, Assignment, Candidacy, Company, Person } from "../../../contracts/crm.js";

export interface Store { people: Person[]; companies: Company[]; assignments: Assignment[]; candidacies: Candidacy[]; activities: Activity[] }

function readDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as T);
}
const readJson = <T>(path: string, fallback: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback);

export function readStore(dataDir: string): Store {
  return {
    people: readDir<Person>(join(dataDir, "person")),
    companies: readDir<Company>(join(dataDir, "company")),
    assignments: readDir<Assignment>(join(dataDir, "assignment")),
    candidacies: readJson<Candidacy[]>(join(dataDir, "candidacies.json"), []),
    activities: readJson<Activity[]>(join(dataDir, "activities.json"), []),
  };
}
