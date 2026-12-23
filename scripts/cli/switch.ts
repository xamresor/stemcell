// `on`, `off`, `workers`, `secret`: which workers this machine runs, and what it had to give them for that.
//
// A new install has every shipped worker switched off (scripts/install.ts), because most of them need a permission, a password or
// an account. `on` asks a person for exactly what the worker's manifest names. It is switched on only when it would work:
// a red worker makes the next release fail its health check, and then nothing at all is upgraded.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadJson, saveJson, type Medium } from "@stem-cell/medium";
import { LOCAL_CELL_CONFIG, LOCAL_ORGANISM_CONFIG, deepMerge, loadLayeredConfig } from "../../cell/src/config.js";
import { checkCell, type Probe } from "../../cell/src/health.js";
import { EFFECT_CLASSES, loadManifest, type EffectClass } from "../../cell/src/manifest.js";
import { Cell } from "../../cell/src/runtime.js";
import type { Args } from "./args.js";
import { person, type Person } from "./ask.js";
import { ENV_FILE, INSTANCE, ROOT, cellNames, connections, grantsNow, isOn, rootOf } from "./context.js";
import { envLine, putIntoEnv } from "./env-file.js";
import { askMailbox, type Login } from "./mailbox.js";

/** What a permission means to somebody who has not read the engine. */
const MEANS: Record<EffectClass, string> = {
  "jira.write": "write into Jira",
  "external.send": "send letters and messages to other people",
  "external.publish": "publish something where others see it",
  "vcs.push": "push code to a repository",
  "territory.write": "write files in a folder of yours",
  "territory.delete": "delete files in a folder of yours",
  "corpus.egress": "hand the texts it reads to the model you chose; with a model on another company's servers they leave this machine",
  payment: "pay",
  "provision.install": "install programs",
};

type Json = Record<string, unknown>;
/** What the owner has set for one worker on this machine. */
export const cellFile = (name: string): string => join(INSTANCE, LOCAL_CELL_CONFIG(name));
/** …and for all of them. */
export const ORGANISM = join(INSTANCE, LOCAL_ORGANISM_CONFIG);

export interface Given {
  allow?: string[];
  /** settings of this worker, as the owner's file keeps them */
  set?: Json;
  /** they go into the instance's .env and nowhere else */
  secrets?: Record<string, string>;
}

/** What the worker's manifest asks for and this machine has not given yet. */
export function lacks(name: string): { effects: EffectClass[]; secrets: string[]; settings: string[]; ask: Record<string, string> } {
  const m = loadManifest(join(rootOf(name), "cell.toml"));
  const config = loadLayeredConfig<Json>(ROOT, rootOf(name), {}, { cellName: name, instanceRoot: INSTANCE });
  const granted = grantsNow();
  return {
    effects: m.effects.filter((e) => !granted.includes(e)),
    secrets: (m.health?.env ?? []).filter((k) => !process.env[k]),
    settings: (m.health?.config ?? []).filter((k) => String(config[k] ?? "").trim() === ""),
    ask: m.health?.ask ?? {},
  };
}

/** `a=1`, `a=text`, `a=["x"]`: a value that reads as JSON is JSON, and everything else is a text. */
function settingOf(pair: string): [string, unknown] {
  const at = pair.indexOf("=");
  if (at < 1) throw new Error(`--set takes name=value, got "${pair}"`);
  const raw = pair.slice(at + 1);
  try {
    return [pair.slice(0, at), JSON.parse(raw)];
  } catch {
    return [pair.slice(0, at), raw];
  }
}

export function keepSecret(name: string, value: string): void {
  putIntoEnv(ENV_FILE, name, value);
  process.env[name] = value;
}

/** This machine's own way to restart what runs. A landing calls it, too (scripts/land.ts). */
export const RELOAD_HOOK = join(INSTANCE, "reload");

/** The processes that run already read their settings when they started. */
export function tellTheRunning(): void {
  if (!existsSync(RELOAD_HOOK)) return;
  const r = spawnSync(RELOAD_HOOK, { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) console.log(`· ${RELOAD_HOOK} did not work, so what runs already has the old settings: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
}

export function reload(): number {
  if (!existsSync(RELOAD_HOOK)) throw new Error(`this machine has no ${RELOAD_HOOK}: start its processes again the way they were started`);
  tellTheRunning();
  console.log("· what runs here reads its settings again");
  return 0;
}

const file = (path: string): { put(v: Json): void; back(): void } => {
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  return { put: (v) => saveJson(path, v), back: () => (before === undefined ? rmSync(path, { force: true }) : writeFileSync(path, before)) };
};

/** Switches it on, looks whether it would work, and takes everything back when it would not. */
export async function switchOn(name: string, m: Medium, given: Given = {}): Promise<Probe[]> {
  for (const e of given.allow ?? []) if (!EFFECT_CLASSES.includes(e as EffectClass)) throw new Error(`there is no permission "${e}": ${EFFECT_CLASSES.join(", ")}`);
  const [own, organism] = [file(cellFile(name)), file(ORGANISM)];
  const now = loadJson<Json>(ORGANISM, {});
  const allowed = Array.isArray(now.effects_allow) ? (now.effects_allow as string[]) : [];
  if (given.allow?.some((e) => !allowed.includes(e))) organism.put({ ...now, effects_allow: [...new Set([...allowed, ...given.allow])] });
  own.put(deepMerge(loadJson<Json>(cellFile(name), {}), { ...given.set, enabled: true }));
  const env = new Map(Object.keys(given.secrets ?? {}).map((k) => [k, process.env[k]]));
  Object.assign(process.env, given.secrets);

  let red: Probe[];
  try {
    const cell = await Cell.open({ cellRoot: rootOf(name), orgRoot: ROOT, instanceRoot: INSTANCE, medium: m, grants: grantsNow() });
    red = (await checkCell({ manifest: cell.manifest, config: cell.config, paths: cell.paths, enabled: true, grants: grantsNow(), delivery: m.delivery, tools: connections() })).probes.filter((p) => !p.ok);
  } catch (e) {
    red = [{ label: (e as Error).message, ok: false }];
  }
  if (red.length) {
    own.back();
    organism.back();
    for (const [k, v] of env) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  } else for (const [k, v] of Object.entries(given.secrets ?? {})) keepSecret(k, v);
  return red;
}

/** The first sentence of what its author says about it. */
export function about(name: string): string {
  const said = loadJson<{ description?: string }>(join(rootOf(name), "package.json"), {}).description ?? "";
  return /^.*?[.:;](?=\s|$)/.exec(said)?.[0].replace(/[.:;]$/, "") ?? said;
}

function known(name: string | undefined, usage: string): string {
  if (name && cellNames.includes(name)) return name;
  throw new Error(`${usage} — ${name ? `there is no worker "${name}"` : "which worker?"} The list: stem-cell workers`);
}

/** The login that another worker of this machine has already, when it is a mailbox. */
function mailboxNow(): Login | undefined {
  const { user, imapHost, imapPort, smtpHost, smtpPort } = loadLayeredConfig<Json>(ROOT, rootOf("mail-gateway"), {}, { cellName: "mail-gateway", instanceRoot: INSTANCE }) as unknown as Login;
  const password = process.env.MAIL_PASSWORD;
  return user && imapHost && password ? { user, password, imapHost, imapPort, smtpHost, smtpPort } : undefined;
}

/** Asks for what is missing. Undefined: the person said no. */
async function askFor(name: string, who: Person, given: Given): Promise<Given | undefined> {
  const missing = lacks(name);
  const out: Given = { allow: [...(given.allow ?? [])], set: { ...given.set }, secrets: { ...given.secrets } };
  for (const e of missing.effects.filter((e) => !out.allow!.includes(e))) {
    if (!(await who.yes(`May ${name} ${missing.ask[e] ?? MEANS[e]}?`, false))) return undefined;
    out.allow!.push(e);
  }
  // a mailbox: from its address the rest is found out, and the login is tried before anything is written
  const [secret] = missing.secrets;
  if (missing.settings.includes("imapHost") && !("imapHost" in out.set!) && secret) {
    const had = mailboxNow();
    const question = missing.ask.user?.replace(/^./, (c) => c.toUpperCase());
    const box = had && (await who.yes(`The same mailbox as the workers write from, ${had.user}?`, true)) ? had : await askMailbox(who, question ? { question } : {});
    if (!box) return undefined;
    const { password, ...set } = box;
    const knows = loadLayeredConfig<Json>(ROOT, rootOf(name), {}, {});
    Object.assign(out.set!, Object.fromEntries(Object.entries(set).filter(([k]) => k in knows)));
    out.secrets![secret] = password;
  }
  for (const key of missing.settings.filter((k) => !(k in out.set!))) {
    const said = await who.text(missing.ask[key] ?? `The setting "${key}"`);
    if (!said) return undefined;
    Object.assign(out.set!, Object.fromEntries([settingOf(`${key}=${said}`)]));
  }
  for (const key of missing.secrets.filter((k) => !(k in out.secrets!))) {
    const said = await who.secret(missing.ask[key] ?? key);
    if (!said) return undefined;
    out.secrets![key] = said;
  }
  return out;
}

/** For somebody who is not at the keyboard: the same thing as a command and as lines for the files. */
function howToGive(name: string, given: Given): string[] {
  const missing = lacks(name);
  const allow = missing.effects.filter((e) => !given.allow?.includes(e));
  const settings = missing.settings.filter((k) => !(k in (given.set ?? {})));
  return [
    ...allow.map((e) => `--allow ${e}      it may ${missing.ask[e] ?? MEANS[e]}`),
    ...settings.map((k) => `--set ${k}=…      ${missing.ask[k] ?? "its setting"}`),
    ...missing.secrets.filter((k) => !(k in (given.secrets ?? {}))).map((k) => `stem-cell secret ${k}      ${missing.ask[k] ?? "typed without being shown"}`),
  ];
}

export async function on(m: Medium, args: Args): Promise<number> {
  const name = known(args.names[0], "stem-cell on <worker> [--allow <permission>] [--set name=value]");
  if (!(await turnOn(name, m, { allow: args.list("allow"), set: Object.fromEntries(args.list("set").map(settingOf)) }))) return 1;
  tellTheRunning();
  console.log(`✅ ${name} is on. Its settings on this machine: ${cellFile(name)}`);
  const cap = loadManifest(join(rootOf(name), "cell.toml")).budget?.max_usd_per_run;
  const short = cap && m.budget.whyNot?.(cap);
  if (short) console.log(`· its work will wait for money: ${short}`);
  return 0;
}

/** Asks a person for what is missing, or says what that is. False: it stays as it was, and the reason has been told. */
export async function turnOn(name: string, m: Medium, given: Given): Promise<boolean> {
  const needs = howToGive(name, given);
  if (needs.length) {
    const who = person();
    if (!who) {
      console.log(`❌ ${name} stays off. It still needs:\n${needs.map((n) => `    ${n}`).join("\n")}`);
      return false;
    }
    who.tell(`${name}: ${about(name)}`);
    const said = await askFor(name, who, given);
    who.leave();
    if (!said) {
      console.log(`· ${name} stays off, and nothing was written`);
      return false;
    }
    given = said;
  }
  const red = await switchOn(name, m, given);
  if (red.length) {
    console.log(`❌ ${name} stays off, and nothing was written. It would not work here:\n${red.map((p) => `    ✗ ${p.label}${p.detail ? ` — ${p.detail}` : ""}`).join("\n")}`);
    return false;
  }
  return true;
}

export function off(m: Medium, args: Args): number {
  const name = known(args.names[0], "stem-cell off <worker>");
  saveJson(cellFile(name), { ...loadJson<Json>(cellFile(name), {}), enabled: false });
  tellTheRunning();
  const waits = m.delivery.depth(name);
  console.log(`· ${name} is off${waits ? `. ${waits} message(s) wait for it, and it takes them when it is on again` : ""}`);
  return 0;
}

export function workers(): number {
  const [here, rest] = [cellNames.filter(isOn), cellNames.filter((n) => !isOn(n))];
  const width = Math.max(...cellNames.map((n) => n.length));
  const show = (names: string[]): void => names.forEach((n) => console.log(`  ${n.padEnd(width)}  ${about(n)}`));
  console.log(here.length ? "on:" : "no worker is on here");
  show(here);
  if (rest.length) console.log("\noff:");
  show(rest);
  console.log("\nstem-cell on <worker> switches one on, and asks for what it needs");
  return 0;
}

export async function secret(_m: Medium, args: Args): Promise<number> {
  const [name] = args.names;
  if (!name) throw new Error("stem-cell secret <NAME> — for example: stem-cell secret TELEGRAM_BOT_TOKEN");
  envLine(name, ""); // a wrong name is said before anybody types a password
  const who = person();
  if (!who) throw new Error(`a secret is typed by a person at a terminal. A script may write the line ${name}=… into ${ENV_FILE} itself`);
  const value = await who.secret(name);
  who.leave();
  if (!value) {
    console.log("· nothing was typed, and nothing was written");
    return 1;
  }
  keepSecret(name, value);
  tellTheRunning();
  console.log(`✅ ${name} is kept in ${ENV_FILE}, which only you can read`);
  return 0;
}
