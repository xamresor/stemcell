// `setup`: three questions after an install. Which model, where to write to you, and who begins. Every one may be left
// empty, and asked again another day.
import { join } from "node:path";
import { loadJson, saveJson, type Medium } from "@stem-cell/medium";
import { LOCAL_ORGANISM_CONFIG } from "../../cell/src/config.js";
import { canJail, loadSandboxPolicy } from "../../cell/src/sandbox.js";
import { person, type Person } from "./ask.js";
import { INSTANCE, MODELS_FILE, ROOT, isOn } from "./context.js";
import { watchMail } from "./habits.js";
import { lookAround, readerOf, use } from "./models.js";
import { ownPlace, placeForOwner } from "./place.js";
import { tellTheRunning, turnOn } from "./switch.js";

type Organism = { effects_allow?: string[]; sandbox?: Record<string, unknown> } & Record<string, unknown>;
const ORGANISM = join(INSTANCE, LOCAL_ORGANISM_CONFIG);
const change = (how: (now: Organism) => Organism): void => saveJson(ORGANISM, how(loadJson<Organism>(ORGANISM, {})));

/** Bubblewrap may have come after the install. Nobody is asked: a wall that works is on. */
function jail(who: Person): void {
  if (loadSandboxPolicy(ROOT, INSTANCE).mode === "bwrap" || !canJail()) return;
  change((now) => ({ ...now, sandbox: { ...now.sandbox, mode: "bwrap" } }));
  who.tell("· the jail is on now: a worker cannot touch your files");
}

async function model(who: Person): Promise<void> {
  const { file } = await lookAround();
  const names = Object.keys(file.models);
  if (!names.length) {
    who.tell("1. Models: none is here yet. Any one of these is enough, and then: stem-cell setup\n   Claude Code or Codex, logged in · Ollama with a model of your own (free, nothing leaves the machine) · a key: stem-cell models add");
    return;
  }
  const about = (n: string): string => {
    const reader = readerOf(file.models[n]!);
    return `${n}${n === file.default ? " (chosen now)" : ""} — ${reader ? `what the workers read goes to ${reader}` : "on a machine of yours, free, nothing leaves"}`;
  };
  const n = await who.choose("1. Which model may the workers ask?", [file.default === undefined ? "none for now" : "leave it as it is", ...names.map(about)]);
  if (!n) return;
  const name = names[n - 1]!;
  const reader = readerOf(file.models[name]!);
  if (reader && !(await who.yes(`   May the workers hand ${reader} the texts they read?`, true))) return;
  use(name, undefined);
  change((now) => ({ ...now, effects_allow: [...new Set([...(now.effects_allow ?? []), "corpus.egress"])] }));
}

async function whereToWrite(who: Person): Promise<"telegram" | "mail" | undefined> {
  const now = ownPlace();
  const n = await who.choose("\n2. Where may the workers write to you, and ask you?", [
    now ? `leave it as it is (${now})` : "nowhere for now",
    "in Telegram, in a chat with a bot of your own. A question comes with a button for each answer",
    "by mail",
  ]);
  const kind = ([undefined, "telegram", "mail"] as const)[n];
  if (kind && !loadJson<Organism>(ORGANISM, {}).language) await language(who);
  return kind;
}

/** Their questions, reports and letters to the owner. The pages and this terminal speak English. */
async function language(who: Person): Promise<void> {
  const known = [["en", "in English"], ["ru", "по-русски"]] as const;
  // the likely one first, because an empty answer takes it
  const all = /^ru/i.test(process.env.LC_ALL ?? process.env.LANG ?? "") ? known.toReversed() : known;
  const n = await who.choose("   In which language?", all.map(([, name]) => name));
  change((now) => ({ ...now, language: all[n]![0] }));
}

interface First {
  say: string;
  go(m: Medium): Promise<unknown>;
}

/** Ready ones only, and ones that somebody without any other setting has a use for on the first day. */
function beginners(): First[] {
  const report = "owner-report";
  return [
    ...(ownPlace() !== undefined && !isOn(report)
      ? [{ say: "a report: every Monday a short letter to you. What was done, what it cost, what waits for you", go: async (m: Medium) => (await turnOn(report, m, {})) && console.log(`✅ ${report} is on. The report of today: stem-cell report`) }]
      : []),
    ...(isOn("mail-habits") ? [] : [{ say: "an apprentice: it watches where you put your letters. When it has foretold that often enough, it asks whether it may do it for you", go: (m: Medium) => watchMail(m) }]),
  ];
}

export async function setup(m: Medium): Promise<number> {
  const who = person();
  if (!who) {
    console.log(`these questions are for a person at a terminal. Without one:\n  stem-cell models find, then stem-cell models use <name>   (${MODELS_FILE})\n  stem-cell place add owner mail <address> --own            where the workers write to you\n  stem-cell workers, then stem-cell on <worker>`);
    return 1;
  }
  who.tell("An empty answer leaves everything as it is, and `stem-cell setup` asks again.\n");
  jail(who);
  await model(who);
  const kind = await whereToWrite(who);
  who.leave(); // what comes now asks questions of its own
  if (kind) await placeForOwner(m, kind);

  const all = beginners();
  const again = all.length ? person() : undefined;
  const n = (await again?.choose("\n3. Who shall begin?", ["nobody for now", ...all.map((f) => f.say)])) ?? 0;
  again?.leave();
  await all[n - 1]?.go(m);
  tellTheRunning();
  console.log("\nEverybody who can work here: stem-cell workers. What waits for you: stem-cell inbox");
  return 0;
}
