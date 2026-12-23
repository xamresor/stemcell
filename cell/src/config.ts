// Configuration in four layers that never overlap in purpose.
//
//   .env                          SECRETS ONLY. Never committed, never in a JSON file.
//   config/organism.json          what the whole instance shares: console URLs, default model,
//                                 budget ceiling, timezone, data root.
//   genome/<name>/config.json     this cell's own knobs: its port, its thresholds, its grants.
//   <instance>/out/config/…       the target machine's say. Never ships.
//
// Precedence is the obvious one — the closer to the code, the stronger — with one deliberate
// exception at the end: the target's own config wins over everything, because that is what lets ONE
// signed package land on machines that disagree. It lives inside out/ on purpose: that directory is
// the instance's state, is symlinked across releases, and never enters an artifact, so switching a
// cartridge off there survives every upgrade and travels nowhere.
//
// Two rules with teeth:
//   1. every cell HAS a config.json, even a nearly empty one. A cell whose knobs are invisible is a
//      cell nobody can deploy differently; the prototype documents what can be tuned.
//   2. a secret in a config file is a BUG, not a shortcut. This module refuses to load such a file
//      rather than letting the value ride along into a run record or a landing package.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadJson } from "@stem-cell/medium";

export const ORGANISM_CONFIG = join("config", "organism.json");
export const CELL_CONFIG = "config.json";
/** target-local overrides, inside out/ — the instance's state dir, which never ships */
export const LOCAL_ORGANISM_CONFIG = join("out", "config", "organism.json");
export const LOCAL_CELL_CONFIG = (cell: string): string => join("out", "config", "cells", `${cell}.json`);

/** Keys whose VALUE would be a secret. Deliberately specific: "key_id" and "keys" are not secrets. */
// Named explicitly rather than by a bare "_key": `idempotency_key` and `sort_key` are structural,
// and a guard that cries wolf on them gets switched off within a week.
const SECRET_KEY = /(^|_)(token|secret|password|passwd|apikey|api_key|access_key|signing_key|secret_key|private_key|credential)s?(_|$)/;
/**
 * …and these suffixes mean the key POINTS AT a secret rather than holding one.
 *
 * The directory words are here because of a real false positive: `credentialsDir` names a folder,
 * and the guard refused to boot the cell that needed it. A path to a secret is not a secret, and a
 * guard that fails on honest configuration teaches people to disable the guard.
 */
const REFERENCE_SUFFIX = /_(url|uri|id|name|path|file|dir|directory|folder|location|policy|hint|env|var|count|limit|enabled|required)$/;

/** camelCase and snake_case are the same word here: apiToken === api_token. */
export function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[.-]/g, "_")
    .toLowerCase();
}

export function looksLikeSecret(key: string): boolean {
  const k = normalizeKey(key);
  return SECRET_KEY.test(k) && !REFERENCE_SUFFIX.test(k);
}

export interface ConfigProblem {
  path: string;
  key: string;
}

/** Every secret-looking key carrying a non-empty string value, with its dotted path. */
export function findSecrets(value: unknown, trail: string[] = []): ConfigProblem[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const out: ConfigProblem[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const path = [...trail, k].join(".");
    if (looksLikeSecret(k) && typeof v === "string" && v.trim() !== "") out.push({ path, key: k });
    out.push(...findSecrets(v, [...trail, k]));
  }
  return out;
}

/** Objects merge key by key; everything else (arrays, scalars) is replaced by the closer layer. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined) return base;
  if (!base || typeof base !== "object" || Array.isArray(base) || !override || typeof override !== "object" || Array.isArray(override)) {
    return override as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export interface ConfigLayers {
  organism: { path: string; present: boolean };
  cell: { path: string; present: boolean };
  localOrganism: { path: string; present: boolean };
  localCell: { path: string; present: boolean };
}

/** Which files actually contributed — printed by the boot gate, so a surprise is visible not silent. */
export function configLayers(orgRoot: string, cellRoot: string, cellName?: string, instanceRoot?: string): ConfigLayers {
  const organism = join(orgRoot, ORGANISM_CONFIG);
  const cell = join(cellRoot, CELL_CONFIG);
  const name = cellName ?? cellRoot.split("/").filter(Boolean).pop() ?? "";
  // local overrides follow the DATA, not the code: they are this machine's say
  const dataRoot = instanceRoot ?? orgRoot;
  const localOrganism = join(dataRoot, LOCAL_ORGANISM_CONFIG);
  const localCell = join(dataRoot, LOCAL_CELL_CONFIG(name));
  return {
    organism: { path: organism, present: existsSync(organism) },
    cell: { path: cell, present: existsSync(cell) },
    localOrganism: { path: localOrganism, present: existsSync(localOrganism) },
    localCell: { path: localCell, present: existsSync(localCell) },
  };
}

/**
 * The deployment's effect allowlist, read from the ORGANISM layers only.
 *
 * Deliberately not from the cell's own config.json. A cartridge that can grant itself the right to
 * send mail is the app-store permission problem with extra steps: the whole point of invariant 10 is
 * that the thing being granted does not hold the pen. So the allowlist lives with the deployment —
 * `config/organism.json` as shipped, and `out/config/organism.json` as the target's final word.
 */
export function loadDeploymentGrants(orgRoot: string, instanceRoot?: string): string[] {
  const out = new Set<string>();
  for (const path of [join(orgRoot, ORGANISM_CONFIG), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM_CONFIG)]) {
    if (!existsSync(path)) continue;
    const raw = loadJson<{ effects_allow?: unknown }>(path, {});
    for (const e of Array.isArray(raw.effects_allow) ? raw.effects_allow : []) if (typeof e === "string") out.add(e);
  }
  return [...out];
}

/**
 * The cells whose messages may keep a high trust label here. From the ORGANISM layers only, like effect
 * grants: a cell that could vouch for itself would vouch for whatever it read.
 */
export function loadTrustCarry(orgRoot: string, instanceRoot?: string): string[] {
  let out: string[] = [];
  for (const path of [join(orgRoot, ORGANISM_CONFIG), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM_CONFIG)]) {
    if (!existsSync(path)) continue;
    const raw = loadJson<{ trust_carry?: unknown }>(path, {});
    // The machine's own list REPLACES the shipped one, so an empty list takes the trust back.
    if (raw.trust_carry !== undefined) out = Array.isArray(raw.trust_carry) ? raw.trust_carry.filter((c): c is string => typeof c === "string") : [];
  }
  return [...new Set(out)];
}

/**
 * What this organism may spend in any 24 hours, from the ORGANISM layers only: a cell cannot raise it. The machine's
 * word wins, and `null` there means "no limit for a day". Undefined = none.
 *
 * The number stood in the shipped config from the start and no code read it (found 2026-12-23).
 */
export function loadDayLimit(orgRoot: string, instanceRoot?: string): number | undefined {
  let limit: number | undefined;
  for (const path of [join(orgRoot, ORGANISM_CONFIG), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM_CONFIG)]) {
    const said = loadJson<{ budget_usd_per_day?: unknown }>(path, {}).budget_usd_per_day;
    if (said === undefined) continue;
    if (said !== null && !(typeof said === "number" && said >= 0)) throw new Error(`${path}: budget_usd_per_day must be a number of dollars, or null for no limit`);
    limit = said ?? undefined;
  }
  return limit;
}

/**
 * The model this machine's owner named for a worker, or for all of them. The shipped files are left out on purpose: a
 * worker's own `model` is its author's hint, and a hint must not send anybody's letters to another service.
 */
export function ownersModel(instanceRoot: string, cell: string): string | undefined {
  const said = (path: string): unknown => loadJson<{ model?: unknown }>(join(instanceRoot, path), {}).model;
  const model = said(LOCAL_CELL_CONFIG(cell)) ?? said(LOCAL_ORGANISM_CONFIG);
  return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

/**
 * When code that this machine has learned is good enough to answer alone (learned.ts): of its last `sample` answers that
 * the model was asked for as well, `goal` in a hundred are the model's. Until then the model checks every one of them.
 *
 * And how it gets there: after `every` new answers of the model the code is written anew, and measured on answers that
 * its writer has not seen, until it gives them all. When so many `tries` in a row have brought nothing, the step is less
 * codable than it was taken for, and nobody tries any more.
 *
 * All four are the owner's word (2026-12-23), for all workers or for a single one, so they are read from the organism's
 * files and from the machine's own ones: `"learned": {"goal": 95, "sample": 50, "every": 20, "tries": 5}`. What a
 * worker's author has shipped does not count: whoever is examined does not say what is enough.
 */
export interface Goal {
  goal: number;
  sample: number;
  every: number;
  tries: number;
  /** the owner of this machine has said what is good enough, so nobody has to ask them again whether it is */
  own?: true;
}

/** For whoever names none. */
export const DEFAULT_GOAL: Goal = { goal: 95, sample: 50, every: 20, tries: 5 };

const MOST = 1000;
const isCount = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= MOST;
const MAY_BE = {
  goal: { is: (n: number): boolean => n >= 50 && n <= 100, words: "a percentage from 50 to 100, for example 95" },
  sample: { is: isCount, words: `a number of answers from 1 to ${MOST}` },
  every: { is: isCount, words: `a number of answers from 1 to ${MOST}` },
  tries: { is: isCount, words: `a number of tries from 1 to ${MOST}` },
};

/** What a file, or a person at the keyboard, says about it. A number that cannot be meant is an error in words. */
export function readGoal(learned: unknown, where: string): Partial<Goal> {
  const said = (typeof learned === "object" && learned !== null ? learned : {}) as Record<string, unknown>;
  const out: Partial<Goal> = {};
  for (const name of Object.keys(MAY_BE) as (keyof typeof MAY_BE)[]) {
    const n = said[name];
    if (n === undefined) continue;
    if (typeof n !== "number" || !MAY_BE[name].is(n)) throw new Error(`${where}: learned.${name} is ${MAY_BE[name].words}, and not ${JSON.stringify(n)}`);
    out[name] = n;
  }
  return out;
}

export function goalOf(orgRoot: string, instanceRoot: string, cell: string): Goal {
  const said = (path: string): Partial<Goal> => readGoal(loadJson<{ learned?: unknown }>(path, {}).learned, path);
  const here = { ...said(join(instanceRoot, LOCAL_ORGANISM_CONFIG)), ...said(join(instanceRoot, LOCAL_CELL_CONFIG(cell))) };
  const own = here.goal !== undefined || here.sample !== undefined;
  return { ...DEFAULT_GOAL, ...said(join(orgRoot, ORGANISM_CONFIG)), ...here, ...(own ? { own } : {}) };
}

// ── policy: the numbers layer 2 must be TOLD rather than know ─────────────────
//
// Every threshold below used to be a `?? 10` inside the module that used it — which reads as harmless
// and is not. A number written into the engine is a business decision the engine made on its own: how
// many clean shadow runs earn a promotion, how many divergences confirm drift, how long a page keeps
// showing work as "waiting for a person". A deployment that disagreed had to edit our code, and the
// answer to "why is this ten" was "because it always was", with no one place to look.
//
// So they live here. Layer 2 MEASURES — it counts matches, divergences and open items — and it is told
// where the lines are. The defaults are still shipped, because a fresh landing must work without anybody
// filling in a form; the difference is that they are shipped from ONE named place instead of five.
export interface Policy {
  /** how far the inbox views look back for work waiting on a person. A display window, not a retention. */
  inboxWindowDays: number;
  /** occurrences before a diagnostic or a canary divergence stops being PENDING and becomes CONFIRMED */
  confirmAfter: number;
  codability: {
    /** how many runs the stability of a step is taken over. How much code has to show is a `Goal` */
    window: number;
    /** below this many runs, stability is `undefined` rather than a number — insufficient evidence is not a verdict */
    minRuns: number;
    /** stability at or above this counts as "stable" for CANDIDACY. Not a licence: only shadow evidence is. */
    stableAt: number;
    /** what share of its runs a step whose learned code answers is still checked with the model, after the first checks (learned.ts) */
    check: number;
    /**
     * How often a part of learned code has to have been right before it may answer alone (ways.ts). At 0.8 one mistake is
     * made good by four right answers. 1 = a part that was wrong once never answers again, 0 = one right answer is enough.
     *
     * It is not the goal, and it does not have to be as high. MEASURED 2026-12-23, twenty codes on the later answers of a
     * live bot: at 0.8 they gave 372 answers and 95 in a hundred were right; at 0.95 they gave 285, and 96 were right.
     */
    wayAt: number;
  };
}

/**
 * The shipped defaults, stated once.
 *
 * Each is an opinion, and each is now somewhere an operator can find and change it: `config/organism.json`
 * under `policy`, or the target's own `out/config/organism.json`.
 */
export const DEFAULT_POLICY: Policy = {
  inboxWindowDays: 90,
  confirmAfter: 2,
  codability: { window: 10, minRuns: 3, stableAt: 1, check: 0.05, wayAt: 0.8 },
};

/** The instance's policy: the shipped defaults, then `config/organism.json`, then the target's own word. */
export function loadPolicy(orgRoot: string, instanceRoot?: string): Policy {
  let policy: Policy = { ...DEFAULT_POLICY, codability: { ...DEFAULT_POLICY.codability } };
  for (const path of [join(orgRoot, ORGANISM_CONFIG), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM_CONFIG)]) {
    if (!existsSync(path)) continue;
    const raw = loadJson<{ policy?: unknown }>(path, {});
    if (raw.policy && typeof raw.policy === "object" && !Array.isArray(raw.policy)) policy = deepMerge(policy, raw.policy);
  }
  return policy;
}

export interface LayeredConfigOptions {
  refuseSecrets?: boolean;
  cellName?: string;
  instanceRoot?: string;
}

export function loadLayeredConfig<T>(orgRoot: string, cellRoot: string, fallback: T, opts: LayeredConfigOptions = {}): T {
  const layers = configLayers(orgRoot, cellRoot, opts.cellName, opts.instanceRoot);
  let merged = fallback;
  for (const layer of [layers.organism, layers.cell, layers.localOrganism, layers.localCell]) {
    if (!layer.present) continue;
    const raw = loadJson<Record<string, unknown>>(layer.path, {});
    if (opts.refuseSecrets !== false) {
      const secrets = findSecrets(raw);
      if (secrets.length) {
        throw new Error(
          `${layer.path}: secrets do not belong in configuration — move ${secrets.map((s) => s.path).join(", ")} to .env ` +
            `and read it from process.env (invariant 8)`,
        );
      }
    }
    merged = deepMerge(merged, raw);
  }
  return merged;
}
