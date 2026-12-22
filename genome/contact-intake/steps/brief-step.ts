// step "brief" — build the two halves of the prompt: the deployment's vocabulary and what the book already
// holds, so the model MATCHES before it invents. Zero tokens.
//
// The vocabulary is rendered here rather than baked into the prompt because it is a DEPLOYMENT's truth: a
// recruiter's instance and a consultant's run the same cartridge with different words.
import { isAbsolute, join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { readStore } from "./store.js";

/** The recruiter's defaults — the same ones crm-gather ships with. */
export const DEFAULT_STAGES = ["Sourced", "Contacted", "Screening", "Submitted to Client", "Interview", "Offer", "Placed"];
export const DEFAULT_ENGAGEMENT_TYPES = ["retained", "contingent"];
export const ACTIVITY_TYPES = ["call", "email", "meeting", "note", "stage_move"];

export interface Vocabulary {
  stages: string[];
  engagementTypes: string[];
  relationshipLevels: string[];
}

const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim()) ? (v as string[]).map((x) => x.trim()) : undefined;

export function vocabularyFrom(cfg: Record<string, unknown>): Vocabulary {
  return {
    stages: strings(cfg["stages"]) ?? DEFAULT_STAGES,
    engagementTypes: strings(cfg["engagementTypes"]) ?? DEFAULT_ENGAGEMENT_TYPES,
    relationshipLevels: strings(cfg["relationshipLevels"]) ?? [],
  };
}

/** The calendar day of a moment on this organism's clock (`timezone` in config/organism.json), not on UTC's. */
export const localDay = (ms: number, timeZone: unknown): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: String(timeZone ?? "UTC"), year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

export function resolveDataDir(cfg: Record<string, unknown>, cellRoot: string): string | undefined {
  const declared = String(cfg["dataDir"] ?? "").trim();
  if (!declared) return undefined;
  return isAbsolute(declared) ? declared : join(cellRoot, declared);
}

export interface BriefOut {
  sent: number;
  today: string;
  from: string;
  text: string;
  vocabularyText: string;
  knownText: string;
  vocabulary: Vocabulary;
  dataDir: string;
  /** every name that went to the model, so record can tell a matched name from an invented one */
  knownPeople: string[];
  knownOrganisations: string[];
}

export default async function briefStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config;
  const dataDir = resolveDataDir(cfg, ctx.paths.cellRoot);
  // A cartridge carries no client. Refusing here, before a model is paid, is the point of the check.
  if (!dataDir) {
    return { output: null, needsHuman: "this instance has not said where the картотека lives: set `dataDir` in out/config/cells/contact-intake.json — the cartridge deliberately ships without it" };
  }

  const text = String(ctx.input["text"] ?? "").trim();
  const from = String(ctx.input["from"] ?? "owner");
  const today = localDay(Date.now(), cfg["timezone"]);
  const vocabulary = vocabularyFrom(cfg);

  const store = readStore(dataDir);
  const limit = Number(cfg["knownLimit"] ?? 200);
  const companyName = new Map(store.companies.map((c) => [c.id, c.name]));
  const knownPeople = store.people.slice(-limit).map((p) => `${p.first_name} ${p.last_name}`.trim());
  const knownOrganisations = [...new Set(store.companies.map((c) => c.name))].slice(-limit);
  const peopleLines = store.people
    .slice(-limit)
    .map((p) => `- ${p.first_name} ${p.last_name}${p.current_title ? `, ${p.current_title}` : ""}${p.current_company_id ? ` @ ${companyName.get(p.current_company_id) ?? p.current_company_id}` : ""}`);
  const orgLines = knownOrganisations.map((n) => `- ${n}`);

  const vocabularyText = [
    `stages (in order; the last is terminal): ${vocabulary.stages.join(" → ")}`,
    `engagementTypes: ${vocabulary.engagementTypes.join(" | ")}`,
    vocabulary.relationshipLevels.length ? `relationshipLevels (in order): ${vocabulary.relationshipLevels.join(" → ")}` : "relationshipLevels: (none — always null)",
    `activityTypes: ${ACTIVITY_TYPES.join(" | ")}`,
  ].join("\n");

  const knownText = [
    peopleLines.length ? `people:\n${peopleLines.join("\n")}` : "people: (the book is empty)",
    orgLines.length ? `organisations:\n${orgLines.join("\n")}` : "organisations: (none yet)",
  ].join("\n");

  return {
    output: {
      sent: text ? 1 : 0,
      today,
      from,
      text,
      vocabularyText,
      knownText,
      vocabulary,
      dataDir,
      knownPeople,
      knownOrganisations,
    } satisfies BriefOut,
  };
}
