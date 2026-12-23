// `place`: the address book of the courier (genome/courier). A name, where that is, and what has to happen before a letter
// goes there. Workers say names; where they lead is written here and nowhere else.
//
// The first place is usually the owner's own: `place add owner telegram` waits for a word from you to your bot, and from
// then on the workers' questions come there with buttons under them.
import { loadJson, saveJson, type Medium } from "@stem-cell/medium";
import { loadLayeredConfig } from "../../cell/src/config.js";
import { readPlaces, ownChat, type Place } from "../../genome/courier/steps/places.js";
import { readLetters } from "../../genome/courier/steps/letter.js";
import { tgApi } from "../../genome/telegram-gateway/steps/telegram.js";
import { readArgs, type Args } from "./args.js";
import { person, type Person } from "./ask.js";
import { letCall } from "./connect.js";
import { INSTANCE, ROOT, connections, isOn, rootOf } from "./context.js";
import { ended, startWorkers } from "./own-process.js";
import { cellFile, lacks, switchOn, tellTheRunning, turnOn } from "./switch.js";

const [COURIER, TELEGRAM, MAIL, INBOX] = ["courier", "telegram-gateway", "mail-gateway", "human-inbox"] as const;
/** Who brings a letter to a place of this kind. */
const BRINGS: Partial<Record<Place["kind"], string>> = { telegram: TELEGRAM, mail: MAIL, partner: "partner-gateway" };
const TOKEN = "TELEGRAM_BOT_TOKEN";
/** What the workers call whoever this machine belongs to (genome/owner-report, genome/apprentice). */
const OWNER = "owner";

type Json = Record<string, unknown>;
interface Settings {
  places?: Record<string, Json>;
  ask?: string;
  holdMinutes?: number;
}
const settingsOf = <T>(worker: string): T => loadLayeredConfig<Json>(ROOT, rootOf(worker), {}, { cellName: worker, instanceRoot: INSTANCE }) as T;
const change = (worker: string, how: (now: Json) => Json): void => saveJson(cellFile(worker), how(loadJson<Json>(cellFile(worker), {})));

const USAGE = `stem-cell place                                       who may be written to from here, and what happens before
  stem-cell place add <name> telegram [<chat number>]   without a number: it waits for a word from you to your bot
  stem-cell place add <name> mail <address>             or '*' when each letter names its address
  stem-cell place add <name> <service>/<tool> --args '{"body": "{{text}}"}'       anything of stem-cell connect
          [--own]                            it is you: never asked about, never held
          [--ask unverified|always|never]    is a person asked first; unverified = when nobody vouches for the content
          [--mistake <dollars>]              what a wrong letter there costs: a writer that made none is asked about less
          [--hold <minutes>]                 how long a letter that nobody was asked about lies with a "stop" under it
  stem-cell place try <name> ['<words>']                sends a line there, the whole way
  stem-cell place remove <name>`;

export async function place(m: Medium, args: Args): Promise<number> {
  const [what = "list", name, ...rest] = args.names;
  if (what === "list") return list();
  if (!["add", "try", "remove"].includes(what)) throw new Error(`no such thing: place ${what}\n  ${USAGE}`);
  if (!name) throw new Error(USAGE);
  const { places = {} } = settingsOf<Settings>(COURIER);
  if (what === "add") {
    if (places[name]) throw new Error(`"${name}" is in the address book already. To begin anew: stem-cell place remove ${name}`);
    return add(m, name, rest, args);
  }
  if (!places[name]) throw new Error(`"${name}" is not in the address book. It has ${Object.keys(places).join(", ") || "nobody yet"}: stem-cell place add ${name}`);
  return what === "try" ? tryIt(m, name, rest.join(" ")) : remove(name);
}

function where(p: Place): string {
  if (p.kind === "telegram") return `chat ${p.chat} in Telegram`;
  if (p.kind === "tool") return `${p.server}/${p.tool}`;
  if (p.kind === "partner") return `the machine of ${p.partner} (stem-cell partner)`;
  return p.mail === "*" ? "mail, to the address that the letter names" : `mail to ${p.mail}`;
}

export function before(p: Place, all: Settings, book: Map<string, Place>): string {
  if (p.own) return "it is you: nothing is asked and nothing waits";
  const ask = p.ask ?? all.ask ?? "unverified";
  if (ask === "always") return "a person sees every letter first";
  const minutes = ownChat(book) ? (p.holdMinutes ?? all.holdMinutes ?? 0) : 0;
  const lies = minutes ? `lies for ${minutes} min with a "stop" under it` : "leaves at once";
  if (ask === "never") return `nobody is asked; a letter ${lies}`;
  const dear = p.mistake === undefined ? "" : `, until its writer has shown that asking costs more than its mistakes ($${p.mistake} each)`;
  return `a person sees a letter first when nobody vouches for its content${dear}; any other one ${lies}`;
}

function list(): number {
  const all = settingsOf<Settings>(COURIER);
  const book = readPlaces(all.places);
  if (!book.size) {
    console.log(`the address book is empty, so nothing can be written to anybody\n  ${USAGE}`);
    return 0;
  }
  console.log(cellFile(COURIER));
  for (const p of book.values()) console.log(`\n${p.name}  ${where(p)}\n  ${before(p, all, book)}`);
  const { askAt } = settingsOf<{ askAt?: string }>(INBOX);
  console.log(`\n${askAt ? `questions to you go to "${askAt}"` : "questions to you wait on the page only (stem-cell inbox)"}`);
  return 0;
}

/** Would every place be reached? A line for `stem-cell health`; undefined = this machine writes to nobody. */
export function placesHold(): { ok: boolean; line: string } | undefined {
  if (!isOn(COURIER)) return undefined;
  const all = settingsOf<Settings>(COURIER);
  let book;
  try {
    book = readPlaces(all.places);
  } catch (e) {
    return { ok: false, line: `the address book: ${(e as Error).message} (${cellFile(COURIER)})` };
  }
  const services = connections();
  const closed = [...book.values()].flatMap((p) => (p.kind === "tool" ? (services.whyNot({ cell: COURIER, server: p.server, tool: p.tool, named: false }) ?? []) : []));
  if (closed.length) return { ok: false, line: `the address book: ${closed.join("; ")}` };
  const asleep = [...new Set([...book.values()].flatMap((p) => BRINGS[p.kind] ?? []))].filter((g) => !isOn(g));
  const notes = [
    ...asleep.map((g) => `${g} is off, and its letters wait (stem-cell on ${g})`),
    ...(ownChat(book) || ![...book.values()].some((p) => !p.own && (p.holdMinutes ?? all.holdMinutes ?? 0) > 0) ? [] : ["no chat of yours is in it, so nobody could press stop and nothing is held back"]),
  ];
  return { ok: true, line: `the address book has ${[...book.keys()].join(", ") || "nobody yet"}${notes.length ? `; ${notes.join("; ")}` : ""}` };
}

async function add(m: Medium, name: string, [kind, to]: string[], args: Args): Promise<number> {
  if (!/^[\p{L}\d][\p{L}\d._-]*$/u.test(name)) throw new Error(`"${name}" is not a name: letters, digits, and - _ . inside`);
  if (!kind) throw new Error(USAGE);
  const [hold, mistake] = [args.number("hold"), args.number("mistake")];
  const rules = {
    ...(args.has("own") ? { own: true } : {}),
    ...(args.text("ask") !== undefined ? { ask: args.text("ask") } : {}),
    ...(hold !== undefined ? { holdMinutes: hold } : {}),
    ...(mistake !== undefined ? { mistake } : {}),
  };
  let entry: Json;
  if (kind === "telegram") {
    const chat = await telegram(m, to, args);
    if (!chat) return 1;
    entry = { telegram: chat.chat, ...rules, ...(chat.own ? { own: true } : {}) };
  } else if (kind === "mail") {
    entry = { mail: to, ...rules };
  } else if (kind.includes("/")) {
    const [server, tool] = [kind.slice(0, kind.indexOf("/")), kind.slice(kind.indexOf("/") + 1)];
    const given = args.text("args");
    if (!given) throw new Error(`what does it get? For example: --args '{"body": "{{text}}"}'. What it takes: stem-cell connect try ${server}`);
    entry = { server, tool, args: JSON.parse(given) as Json, ...rules };
    if (!readPlaces({ [name]: entry }).size || (await letCall(server, tool, COURIER))) return 1;
  } else if (kind === "partner") throw new Error(`a partner's machine comes with its card: stem-cell partner add ${name} <card>`);
  else throw new Error(`"${kind}" is no kind of place\n  ${USAGE}`);
  if (!(await keep(m, name, entry, args.list("allow")))) return 1;
  tellTheRunning();
  const all = settingsOf<Settings>(COURIER);
  const book = readPlaces(all.places);
  const p = book.get(name)!;
  console.log(`✅ ${name}: ${where(p)}. ${before(p, all, book).replace(/^./, (c) => c.toUpperCase())}`);
  if (kind === "mail" && !isOn(MAIL)) console.log(`· the letters wait until ${MAIL} is on: stem-cell on ${MAIL}`);
  if (p.own && settingsOf<{ askAt?: string }>(INBOX).askAt === name) console.log(`· what the workers may not decide is asked there${kind === "telegram" ? ", with a button for each answer" : ""}`);
  console.log(`· see it work: stem-cell place try ${name}`);
  return 0;
}

/** Where the owner is written to by now, in words. Undefined: nowhere. */
export function ownPlace(): string | undefined {
  const own = [...readPlaces(settingsOf<Settings>(COURIER).places).values()].find((p) => p.own);
  return own && `${own.name}: ${where(own)}`;
}

/** For `stem-cell setup`: the owner's own place, and everything that it needs is asked on the way. */
export async function placeForOwner(m: Medium, kind: "telegram" | "mail"): Promise<boolean> {
  if (kind === "mail" && !isOn(MAIL) && !(await turnOn(MAIL, m, {}))) return false;
  const to = kind === "mail" ? [settingsOf<{ user: string }>(MAIL).user] : [];
  return (await add(m, OWNER, [kind, ...to], readArgs(["--own"], { own: { type: "boolean" } }))) === 0;
}

/**
 * Into the book; and the owner's first own place is where the questions go. Nothing is written when somebody says no.
 *
 * The page of the questions is switched on with any place (2026-12-23): on a new machine it is off like all the others,
 * and a letter that waited for a person's yes had nobody to ask. The question went on the wire and nobody took it.
 */
export async function keep(m: Medium, name: string, entry: Json, allow: string[] = []): Promise<boolean> {
  readPlaces({ [name]: entry });
  if (!(await turnOn(COURIER, m, { allow, set: { places: { [name]: entry } } }))) return false;
  const goThere = entry.own === true && !settingsOf<{ askAt?: string }>(INBOX).askAt;
  if (goThere || !isOn(INBOX)) {
    const red = await switchOn(INBOX, m, goThere ? { set: { askAt: name } } : {});
    if (red.length) console.log(`· ${goThere ? "questions do not go there yet" : `questions are not asked yet, ${INBOX} stays off`}: ${red.map((p) => p.label).join(", ")}`);
  }
  return true;
}

interface Chat {
  chat: number;
  /** the owner's own */
  own: boolean;
}

/** A chat of the owner's bot, and the gateway that writes there switched on. */
async function telegram(m: Medium, number: string | undefined, args: Args): Promise<Chat | undefined> {
  if (number === undefined && isOn(TELEGRAM)) throw new Error(`${TELEGRAM} reads the bot's messages now, so nobody else can. Give the number of the chat, or switch it off for a moment: stem-cell off ${TELEGRAM}`);
  const who = person();
  const token = process.env[TOKEN] ?? (await who?.secret(lacks(TELEGRAM).ask[TOKEN] ?? TOKEN));
  if (!token) throw new Error(`a bot is needed first. Write /newbot to @BotFather in Telegram, and then: stem-cell secret ${TOKEN}`);
  if (number === undefined && !who) throw new Error("without a person at the terminal it needs the number of the chat");
  const chat = number === undefined ? await findChat(who!, token) : Number(number);
  who?.leave();
  if (chat === undefined) return undefined;
  const own = number === undefined || args.has("own");
  // a word from an allowed chat is an order to the workers, so only the owner's own chat is
  const { allowedChats = [] } = settingsOf<{ allowedChats?: number[] }>(TELEGRAM);
  const set = own ? { allowedChats: [...new Set([...allowedChats, chat])] } : {};
  return (await turnOn(TELEGRAM, m, { allow: args.list("allow"), set, secrets: process.env[TOKEN] ? {} : { [TOKEN]: token } })) ? { chat, own } : undefined;
}

const WAIT_MS = 120_000;

/** With no number it is found by the owner's own word to the bot. */
export async function findChat(who: Person, token: string, waitMs = WAIT_MS): Promise<number | undefined> {
  const bot = tgApi(token);
  const { username } = await bot.me();
  who.tell(`Now write any word to @${username} in Telegram. I wait for two minutes.`);
  const until = Date.now() + waitMs;
  let next = 0;
  while (Date.now() < until) {
    for (const u of await bot.getUpdates(next, 10)) {
      next = u.update_id + 1;
      const { chat, from, text } = u.message ?? {};
      if (chat?.type !== "private") continue; // in a group everybody could answer for the owner
      if (!(await who.yes(`${from?.username ? `@${from.username}` : (from?.first_name ?? "Somebody")} wrote "${(text ?? "").slice(0, 40)}". Is that you?`, true))) continue;
      await bot.getUpdates(next, 0); // this word was for us, and no order to the workers
      return chat.id;
    }
  }
  who.tell("· nobody wrote, and nothing was changed");
  return undefined;
}

function remove(name: string): number {
  change(COURIER, (now) => {
    const { [name]: _gone, ...places } = (now.places ?? {}) as Record<string, Json>;
    return { ...now, places };
  });
  if (settingsOf<{ askAt?: string }>(INBOX).askAt === name) {
    change(INBOX, (now) => ({ ...now, askAt: "" }));
    console.log("· questions to you wait on the page only now (stem-cell inbox)");
  }
  tellTheRunning();
  console.log(`· ${name} is not in the address book any more. A letter that still goes there stops and waits for a person`);
  return 0;
}

/** The whole way, with the workers in processes of their own as always. */
async function tryIt(m: Medium, name: string, words: string): Promise<number> {
  const text = words || "This is a trial of stem-cell place. If you can read it, it works.";
  await ended(startWorkers([COURIER], ["run", COURIER, "--json", JSON.stringify({ to: name, text })]));
  for (const worker of [INBOX, COURIER, TELEGRAM, MAIL]) {
    if (isOn(worker) && m.delivery.ready().includes(worker)) await ended(startWorkers([worker], ["pump", worker, "--max", "1"]));
  }
  const l = readLetters({ paths: { cellOut: `${INSTANCE}/out/cells/${COURIER}` } } as Parameters<typeof readLetters>[0]).findLast((x) => x.to === name && x.text === text);
  if (!l) return 1;
  if (l.route === "ask") console.log(`· nobody vouches for its content, so a person is asked first: ${settingsOf<{ askAt?: string }>(INBOX).askAt || "stem-cell inbox"}`);
  else if (l.route === "hold") console.log(`· it leaves at ${l.due}, and until then your chat has a "stop" under it`);
  return 0;
}
