// `partner`: the firms whose machines speak with this one (genome/partner-gateway). An order goes from a worker here to a
// worker there, signed, and the invoice comes back the same way.
//
// The one moment that decides everything is the adding: from then on, whoever has that key is this partner. So the card is
// shown with four groups of letters, and the owner is asked whether they were compared on the telephone.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getJson, loadJson, saveJson, type Medium } from "@stem-cell/medium";
import { loadLayeredConfig } from "../../cell/src/config.js";
import { Liveness, copiesOf } from "../../cell/src/liveness.js";
import { readPlaces } from "../../genome/courier/steps/places.js";
import { isNearUrl, readBook, type Partner } from "../../genome/partner-gateway/steps/book.js";
import { short } from "../../genome/partner-gateway/steps/bridge.js";
import { HELLO, MEDIA_TYPE, cardFor, fingerprintOf, isKind, publicKeyOf, readCard, type Card } from "../../genome/partner-gateway/steps/parcel.js";
import { Shelf, type Kept } from "../../genome/partner-gateway/steps/shelf.js";
import type { Args } from "./args.js";
import { person } from "./ask.js";
import { INSTANCE, ROOT, VERSION, isOn, requireRegistry, rootOf } from "./context.js";
import { ownSecret } from "./own-key.js";
import { ended, startWorkers } from "./own-process.js";
import { DEFAULT_PARTNER_PORT, GATEWAY, servePartnerDoor, type Settings } from "./partner-door.js";
import { before, keep } from "./place.js";
import { untilStopped } from "./processes.js";
import { cellFile, tellTheRunning, turnOn } from "./switch.js";

const [COURIER, MAIL] = ["courier", "mail-gateway"] as const;
const CELL_OUT = join(INSTANCE, "out", "cells", GATEWAY);
type Json = Record<string, unknown>;
interface Feed {
  from?: string;
  source?: string;
  only?: string;
}

const USAGE = `stem-cell partner                                  who they are, and what went there and came
  stem-cell partner card --name "Bakery Ltd" [--mail] [--url <address>]   who you are for them. Give it to a partner:
                                                     --mail = your workers' mailbox, --url = your door (partner door)
  stem-cell partner add <name> <their card: the text, a file, or the address of their door>
          [--takes order,invoice]                    what goes to your workers; everything else is shown to you first
          [--ask unverified|always|never] [--mistake <dollars>] [--hold <minutes>]
                                                     what happens before something goes there, as in stem-cell place
  stem-cell partner takes <name> [order,invoice]     the same, said later
  stem-cell partner try <name>                       sends a line there the whole way
  stem-cell partner again <parcel>                   sends one that was not signed for once more
  stem-cell partner remove <name>
  stem-cell partner door [--port ${DEFAULT_PARTNER_PORT}]                takes their parcels; a server with https stands in front of it`;

const settingsOf = <T>(worker: string): T => loadLayeredConfig<Json>(ROOT, rootOf(worker), {}, { cellName: worker, instanceRoot: INSTANCE }) as T;
const change = (worker: string, how: (now: Json) => Json): void => saveJson(cellFile(worker), how(loadJson<Json>(cellFile(worker), {})));
const mine = (): Settings => settingsOf<Settings>(GATEWAY);
const book = (): Map<string, Partner> => readBook(mine().partners);
const shelf = new Shelf(CELL_OUT);
const kindsIn = (texts: string[]): string[] => texts.flatMap((t) => t.split(",")).map((k) => k.trim()).filter(Boolean);

function named(name: string | undefined): Partner {
  const p = name ? book().get(name) : undefined;
  if (p) return p;
  throw new Error(`${name ? `"${name}" is no partner of this machine` : "which partner?"}. It has ${[...book().keys()].join(", ") || "none yet"}\n  ${USAGE}`);
}

export async function partner(m: Medium, args: Args): Promise<number> {
  const [what = "list", name, ...rest] = args.names;
  switch (what) {
    case "list":
      return list();
    case "card":
      return card(args);
    case "add":
      return add(m, name, rest[0], args);
    case "takes":
      return takes(named(name), kindsIn(rest));
    case "try":
      return tryIt(m, named(name));
    case "again":
      return again(m, name);
    case "remove":
      return remove(named(name).name);
    case "door":
      return door(m, args.number("port"));
    default:
      throw new Error(`no such thing: partner ${what}\n  ${USAGE}`);
  }
}

// ── who we are ────────────────────────────────────────────────────────────────

function meNow(): (Omit<Card, "key"> & { key: string }) | undefined {
  const { name, mail, url } = mine().me ?? {};
  const secret = process.env.STEM_CELL_KEY;
  return name && secret ? { key: publicKeyOf(secret), name, ...(mail ? { mail } : {}), ...(url ? { url } : {}) } : undefined;
}

async function card(args: Args): Promise<number> {
  const had = mine().me ?? {};
  const who = args.text("name") ?? had.name ?? (await nameOfFirm());
  const url = args.text("url")?.replace(/\/+$/, "") ?? had.url;
  const box = settingsOf<{ user?: string }>(MAIL).user;
  if (args.has("mail") && !box) throw new Error(`your workers have no mailbox yet: stem-cell on ${MAIL}`);
  const mail = args.has("mail") ? box : had.mail;
  if (!mail && !url) throw new Error(`a partner has to know where to send something. Give --mail${box ? ` (${box})` : ""}, or --url with the address of your door, or both`);
  if (url && url.startsWith("http:") && !isNearUrl(url)) throw new Error("over http everybody on the way could read what they send. Use https");
  const me = { name: who, ...(mail ? { mail } : {}), ...(url ? { url } : {}) };
  const text = cardFor(me, new Date().toISOString(), ownSecret());
  change(GATEWAY, (now) => ({ ...now, me }));
  tellTheRunning();
  // the card alone on stdout, so that it can go into a file or a mail
  console.error(`· this is your card. It is no secret: send it to the partner. They add it with: stem-cell partner add <name> <card>\n· ${who} · ${[mail, url].filter(Boolean).join(" · ")}\n· tell them these letters on the telephone: ${fingerprintOf(readCard(text).key)}\n`);
  console.log(text);
  return 0;
}

async function nameOfFirm(): Promise<string> {
  const who = person();
  const name = await who?.text("What is your firm called?");
  who?.leave();
  if (!name) throw new Error('who are you for a partner? --name "Bakery Ltd"');
  return name;
}

// ── who they are ──────────────────────────────────────────────────────────────

/** From the card itself, from a file, or from the door of the partner. Lines that a mail has broken are put together. */
async function cardFrom(given: string): Promise<Card> {
  let text = existsSync(given) ? readFileSync(given, "utf8") : given;
  if (URL.canParse(given) && /^https?:/.test(given)) {
    if (given.startsWith("http:") && !isNearUrl(given)) throw new Error("over http somebody on the way could give you another card. Use https");
    const r = await getJson(`${given.replace(/\/+$/, "")}/card`, { signal: AbortSignal.timeout(20_000), most: 100_000 });
    if (r.status !== 200) throw new Error(`there is no card at ${given}: it answered ${r.status}`);
    text = r.text;
  }
  return readCard(text.replace(/\s+/g, ""));
}

async function add(m: Medium, name: string | undefined, given: string | undefined, args: Args): Promise<number> {
  if (!name || !given) throw new Error(USAGE);
  if (!/^[\p{L}\d][\p{L}\d._-]*$/u.test(name)) throw new Error(`"${name}" is not a name: letters, digits, and - _ . inside`);
  const { key, name: firm, ...where } = await cardFrom(given);
  if (key === publicKeyOf(ownSecret())) throw new Error("this is your own card. The partner needs it, and you need theirs");
  const had = book().get(name);
  if (had && had.key !== key) throw new Error(`"${name}" is another machine (${fingerprintOf(had.key)}). If they have a new one, and you have heard that from them: stem-cell partner remove ${name}`);
  const entry = { key, firm, ...where, takes: args.text("takes") === undefined ? (had?.takes ?? []) : kindsIn([args.text("takes")!]) };
  readBook({ ...(mine().partners as Json), [name]: entry });

  const places = settingsOf<{ places?: Record<string, Json> }>(COURIER).places ?? {};
  const there = readPlaces(places).get(name);
  if (there && there.kind !== "partner") throw new Error(`"${name}" is in the address book as something else. Take another name, or: stem-cell place remove ${name}`);
  const feeds = feedsWith(name, where);

  if (!had && !(await isItThem(firm, key, where, args.has("yes")))) return 1;
  if (!(await turnOn(GATEWAY, m, { allow: args.list("allow") }))) return 1;
  if (feeds && !(await turnOn(MAIL, m, { allow: args.list("allow"), set: { feeds } }))) return 1;
  change(GATEWAY, (now) => ({ ...now, partners: { ...(now.partners as Json), [name]: entry } }));
  const [hold, mistake] = [args.number("hold"), args.number("mistake")];
  const rules = { ...(args.text("ask") !== undefined ? { ask: args.text("ask") } : {}), ...(hold !== undefined ? { holdMinutes: hold } : {}), ...(mistake !== undefined ? { mistake } : {}) };
  if (!(await keep(m, name, { partner: name, ...rules }, args.list("allow")))) return 1;
  tellTheRunning();

  const courier = settingsOf<{ places?: Record<string, Json> }>(COURIER);
  const all = readPlaces(courier.places);
  console.log(`✅ ${name}: ${firm}, ${way(entry)}\n· before something goes there: ${before(all.get(name)!, courier, all)}\n· ${whatTakes(entry.takes)}`);
  if (!meNow()) console.log("· they cannot send you anything yet: stem-cell partner card makes a card for them");
  else if (!where.mail && !mine().me?.url) console.log("· they cannot send you anything yet: their machine writes no mail, and there is no door of yours on your card (stem-cell partner card --url …)");
  console.log(`· see it work: stem-cell partner try ${name}`);
  return 0;
}

const way = (p: { mail?: string; url?: string }): string => (p.url ? `through their door ${p.url}` : `by mail to ${p.mail}`);
const whatTakes = (kinds: string[]): string => (kinds.length ? `${kinds.join(", ")} from them goes to your workers, and everything else is shown to you first` : "whatever comes from them is shown to you first");

async function isItThem(firm: string, key: string, where: { mail?: string; url?: string }, yes: boolean): Promise<boolean> {
  const near = where.url && isNearUrl(where.url) ? " (this address is in your own network)" : "";
  const shown = `The card says: ${firm}${where.mail ? `, ${where.mail}` : ""}${where.url ? `, ${where.url}${near}` : ""}\nIts key: ${fingerprintOf(key)}`;
  if (yes) {
    console.log(shown);
    return true;
  }
  const who = person();
  if (!who) throw new Error(`${shown}\nSomebody has to compare the key with them on the telephone. A script that knows it is right says --yes`);
  who.tell(`${shown}\nCall them and compare it, letter by letter. A card that came by mail could have been changed on the way, and then a stranger would be your partner.`);
  const same = await who.yes("Do they read out the same?", false);
  who.leave();
  if (!same) console.log("· nothing was written");
  return same;
}

/** The mail of a partner's machine is read for its parcels only. Undefined: nothing comes from there by mail. */
function feedsWith(name: string, { mail, url }: { mail?: string; url?: string }): Feed[] | undefined {
  // they write by mail when our card has no door on it, and sign by mail for what came by mail
  if (!mail || (url && mine().me?.url)) return undefined;
  const source = `partner:${name}`;
  const others = (settingsOf<{ feeds?: Feed[] }>(MAIL).feeds ?? []).filter((f) => f.source !== source);
  const taken = others.find((f) => f.from?.toLowerCase() === mail.toLowerCase());
  if (taken) throw new Error(`the letters of ${mail} go to "${taken.source ?? "?"}" already (feeds in ${cellFile(MAIL)}), so the parcels would not be seen`);
  return [...others, { from: mail, source, only: MEDIA_TYPE }];
}

function takes(p: Partner, kinds: string[]): number {
  const odd = kinds.find((k) => !isKind(k));
  if (odd !== undefined) throw new Error(`"${odd}" is no name for a kind of message: one word of small letters, for example order`);
  change(GATEWAY, (now) => {
    const partners = now.partners as Record<string, Json>;
    return { ...now, partners: { ...partners, [p.name]: { ...partners[p.name], takes: kinds } } };
  });
  tellTheRunning();
  console.log(`· ${p.name}: ${whatTakes(kinds)}`);
  return 0;
}

function remove(name: string): number {
  const without = (table: unknown): Json => Object.fromEntries(Object.entries((table ?? {}) as Json).filter(([k]) => k !== name));
  change(GATEWAY, (now) => ({ ...now, partners: without(now.partners) }));
  const { places = {} } = settingsOf<{ places?: Record<string, Json> }>(COURIER);
  if (places[name]?.partner === name) change(COURIER, (now) => ({ ...now, places: without(now.places) }));
  const { feeds = [] } = settingsOf<{ feeds?: Feed[] }>(MAIL);
  if (feeds.some((f) => f.source === `partner:${name}`)) change(MAIL, (now) => ({ ...now, feeds: feeds.filter((f) => f.source !== `partner:${name}`) }));
  tellTheRunning();
  console.log(`· ${name} is a stranger here from now on. What was sent and received stays in ${join(CELL_OUT, "parcels")}`);
  return 0;
}

// ── what went and came ────────────────────────────────────────────────────────

const BECAME = { given: "went to the workers", asked: "waits for your word: stem-cell inbox", left: "nothing was done with it" } as const;
const line = (k: Kept & { id: string }): string =>
  `${k.way === "out" ? "→" : "←"} ${k.at.slice(0, 16).replace("T", " ")}  ${k.kind} ${short(k.id)}  ${k.way === "out" ? (k.receipt ? "they have signed for it" : "not signed for yet") : k.kind === HELLO ? "a trial" : BECAME[k.state ?? "left"]}`;

function list(): number {
  const [me, partners, all] = [meNow(), [...book().values()], shelf.all()];
  if (me) console.log(`you: ${me.name} · ${[me.mail, me.url].filter(Boolean).join(" · ")} · ${fingerprintOf(me.key)}`);
  if (!partners.length) {
    console.log(`there is no partner yet\n  ${USAGE}`);
    return 0;
  }
  for (const p of partners) {
    console.log(`\n${p.name}: ${p.firm}, ${way(p)} · ${fingerprintOf(p.key)}\n  ${whatTakes(p.takes)}`);
    for (const k of all.filter((x) => x.partner === p.name).slice(-5)) console.log(`  ${line(k)}`);
  }
  if (!isOn(GATEWAY)) console.log(`\n${GATEWAY} is off, so nothing goes and nothing comes: stem-cell on ${GATEWAY}`);
  if (me?.url && !isOpen()) console.log("\nthe door for them is not open: systemctl --user enable --now stem-cell-partner, or here and now: stem-cell partner door");
  return 0;
}

/** Would the partners be reached? A line for `stem-cell health`; undefined = this machine has none. */
export function partnersHold(): { ok: boolean; line: string } | undefined {
  if (!isOn(GATEWAY)) return undefined;
  try {
    const all = [...book().values()];
    const byMail = all.filter((p) => !p.url).map((p) => p.name);
    const notes = [
      ...(byMail.length && !isOn(MAIL) ? [`${MAIL} is off, so nothing goes to ${byMail.join(", ")}`] : []),
      ...(mine().me?.url && !isOpen() ? ["the door for them is not open (stem-cell partner door)"] : []),
    ];
    return { ok: true, line: `partners: ${all.map((p) => p.name).join(", ") || "none yet"}${notes.length ? `; ${notes.join("; ")}` : ""}` };
  } catch (e) {
    return { ok: false, line: `the partners: ${(e as Error).message} (${cellFile(GATEWAY)})` };
  }
}

/** One turn of the gateway, and of the mail when the parcel goes by mail. */
async function sendNow(m: Medium, input: Json): Promise<void> {
  await ended(startWorkers([GATEWAY], ["run", GATEWAY, "--json", JSON.stringify(input)]));
  if (isOn(MAIL) && m.delivery.ready().includes(MAIL)) await ended(startWorkers([MAIL], ["pump", MAIL, "--max", "1"]));
}

function tell(k: (Kept & { id: string }) | undefined, p: Partner): number {
  if (!k) return 1; // it has said itself why nothing left
  console.log(k.receipt ? `✅ the machine of ${p.name} has signed for it` : p.url ? "· it goes again by itself, and stem-cell partner shows when they have signed for it" : "· the letter has left. Their signature comes with a letter, too, and stem-cell partner shows it then");
  return 0;
}

async function tryIt(m: Medium, p: Partner): Promise<number> {
  const had = new Set(shelf.all().map((k) => k.id));
  await sendNow(m, { partner: p.name, kind: HELLO, body: { text: "This is a trial of stem-cell partner. If you can read it, it works." } });
  return tell(shelf.all().findLast((k) => !had.has(k.id) && k.way === "out"), p);
}

async function again(m: Medium, which: string | undefined): Promise<number> {
  const found = which ? shelf.all().filter((k) => k.way === "out" && k.id.startsWith(which)) : [];
  if (found.length !== 1) throw new Error(`${found.length ? "more than one parcel begins" : "no parcel that left from here begins"} with "${which ?? ""}": stem-cell partner shows them`);
  await sendNow(m, { again: found[0]!.id });
  return tell(shelf.all().find((k) => k.id === found[0]!.id), named(found[0]!.partner));
}

// ── the door ──────────────────────────────────────────────────────────────────

const isOpen = (): boolean => copiesOf(INSTANCE).some((c) => c.role === "partner" && c.state === "alive");

async function door(m: Medium, port: number | undefined): Promise<number> {
  const opened = await servePartnerDoor({
    secret: ownSecret(),
    settings: mine,
    works: () => isOn(GATEWAY),
    cellOut: CELL_OUT,
    delivery: m.delivery,
    registry: requireRegistry(),
    clock: m.clock,
    version: VERSION,
    port: port ?? (Number(process.env.STEM_CELL_PARTNER_PORT) || DEFAULT_PARTNER_PORT),
  });
  console.log(`🤝 the partners' door is open on 127.0.0.1:${opened.port}${mine().me?.url ? `, and a server with https brings ${mine().me!.url} here` : ". From outside a server with https has to bring them here; its address belongs on your card: stem-cell partner card --url https://…"}`);
  const alive = new Liveness(INSTANCE, "partner", "partner");
  const beat = setInterval(() => alive.beat(), 15_000);
  beat.unref();
  await untilStopped();
  clearInterval(beat);
  alive.stop();
  await opened.close();
  return 0;
}
