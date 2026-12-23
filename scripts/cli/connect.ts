// `connect`: the outside services of this machine, and which worker may ask them for what.
//
// The list is a file of the owner's, out/config/connections.json (medium/src/connections.ts). To connect a service and to
// allow something are two commands on purpose: the first lets nobody do anything.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ANYBODY, ToolFailure, loadJson, parseConnections, saveJson, variablesOf, type Connection, type ConnectionsFile, type Medium, type OutsideTool } from "@stem-cell/medium";
import type { Args } from "./args.js";
import { person, type Person } from "./ask.js";
import { CONNECTIONS_FILE, ENV_FILE, ROOT, cellNames, connections } from "./context.js";
import { keepSecret, tellTheRunning } from "./switch.js";

/** A service that many have: how to get there is written down once (config/services.json). */
interface Known {
  about: string;
  /** `{{address}}` is asked and stands in the list; `${NAME}` is asked without being shown, and goes into .env */
  connection: Omit<Connection, "tools">;
  ask: Record<string, string>;
  /** where that came from, and whether somebody has started it */
  checked: string;
}
/** The one that asks a person first (genome/courier). */
const COURIER = "courier";
const known = (): Record<string, Known> => loadJson<{ services: Record<string, Known> }>(join(ROOT, "config", "services.json"), { services: {} }).services;

const usage = (): string => `stem-cell connect                                   what is connected, and who may call what
  stem-cell connect add <service>                     one that it knows: ${Object.keys(known()).join(", ")}
  stem-cell connect add <name> --url https://… [--key <VAR>]       any other one, by its address,
  stem-cell connect add <name> [--env <VAR>]… -- <command> …       or as a program of this machine
  stem-cell connect try <name>                        greets it and shows its tools
  stem-cell connect allow|deny <name> <tool>… [--worker <cell>]
  stem-cell connect open <name> <folder>… [--write]   a program in the jail sees no folder of yours but these
  stem-cell connect call <name> <tool> ['<json>']     calls one by hand
  stem-cell connect remove <name>`;

export async function connect(_m: Medium, args: Args): Promise<number> {
  const [what = "list", name, ...rest] = args.names;
  if (what === "list") return list();
  if (!["add", "try", "allow", "deny", "open", "call", "remove"].includes(what)) throw new Error(`no such thing: connect ${what}\n  ${usage()}`);
  if (!name) throw new Error(usage());
  if (what === "add") return add(name, rest, args);
  const file = read();
  if (!Object.hasOwn(file.servers, name)) throw new Error(`"${name}" is not connected. The list has ${Object.keys(file.servers).join(", ") || "nothing yet"}: stem-cell connect add ${name}`);
  switch (what) {
    case "try":
      return greet(name);
    case "allow":
      return allow(file, name, rest, args.text("worker"));
    case "deny":
      return deny(file, name, rest, args.text("worker"));
    case "open":
      return open(file, name, rest, args.has("write") ? "writes" : "reads");
    case "call":
      return call(name, rest[0], rest[1]);
    default:
      return remove(file, name);
  }
}

const read = (): ConnectionsFile => parseConnections(loadJson<unknown>(CONNECTIONS_FILE, {}), CONNECTIONS_FILE);

/** Checked before it is written, so a mistake never replaces a list that works. What runs has read the old one. */
function save(file: ConnectionsFile): void {
  saveJson(CONNECTIONS_FILE, parseConnections(file, CONNECTIONS_FILE));
  tellTheRunning();
}

const where = (c: Connection): string => c.url ?? [c.command, ...(c.args ?? [])].join(" ");

function list(): number {
  const services = connections();
  if (services.problem) {
    console.log(`❌ ${services.problem}`);
    return 1;
  }
  if (!services.names().length) {
    console.log(`nothing is connected here yet\n  ${usage()}`);
    return 0;
  }
  console.log(CONNECTIONS_FILE);
  for (const name of services.names()) {
    const c = services.entry(name)!;
    const waits = services.unset(name);
    console.log(`\n${name}  ${where(c)}${waits.length ? `\n  ❌ it waits for ${waits.join(", ")}: stem-cell secret ${waits[0]}` : ""}`);
    for (const how of ["reads", "writes"] as const) if (c[how]?.length) console.log(`  ${how} ${c[how].join(", ")}`);
    const width = Math.max(0, ...Object.keys(c.tools).map((t) => t.length));
    for (const [tool, who] of Object.entries(c.tools)) console.log(`  ${tool.padEnd(width)}  ${[who].flat().map((w) => (w === ANYBODY ? "every worker whose manifest names it" : w)).join(", ")}`);
    if (!Object.keys(c.tools).length) console.log(`  nobody may call anything: stem-cell connect try ${name}, then stem-cell connect allow ${name} <tool>`);
  }
  return 0;
}

/** `--env NAME` hands a variable of .env on, `--env NAME=value` is a setting that anybody may read. */
const envOf = (pairs: string[]): Record<string, string> => Object.fromEntries(pairs.map((p) => (p.includes("=") ? [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] : [p, `\${${p}}`])));

/** The questions of a service it knows. The answers that are no secret become a part of the entry. */
async function filled(name: string, k: Known, given: Record<string, string>, who: Person | undefined): Promise<Omit<Connection, "tools">> {
  const missing = [...new Set([...JSON.stringify(k.connection).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))].filter((n) => !(n in given));
  if (missing.length && !who) throw new Error(`${name} needs to know:\n${missing.map((n) => `    --set ${n}=…   ${k.ask[n] ?? n}`).join("\n")}`);
  const said = { ...given };
  for (const n of missing) {
    said[n] = await who!.text(k.ask[n] ?? n);
    if (!said[n]) throw new Error("nothing was typed, and nothing was written");
  }
  return JSON.parse(JSON.stringify(k.connection).replace(/\{\{(\w+)\}\}/g, (_, n: string) => JSON.stringify(said[n]).slice(1, -1))) as Omit<Connection, "tools">;
}

async function add(name: string, command: string[], args: Args): Promise<number> {
  const file = read();
  if (Object.hasOwn(file.servers, name)) throw new Error(`"${name}" is connected already. To begin anew: stem-cell connect remove ${name}`);
  const [url, key, env] = [args.text("url"), args.text("key"), envOf(args.list("env"))];
  const k = known()[name];
  const own = url !== undefined || command.length > 0;
  if (!own && !k) throw new Error(`"${name}" is not a service it knows, so it needs an address or a command\n  ${usage()}`);
  const who = person();
  try {
    if (!own) who?.tell(`${name}: ${k!.about}`);
    const entry = own
      ? url !== undefined
        ? { url, ...(key ? { headers: { Authorization: `Bearer \${${key}}` } } : {}) }
        : { command: command[0]!, ...(command.length > 1 ? { args: command.slice(1) } : {}), ...(Object.keys(env).length ? { env } : {}) }
      : await filled(name, k!, envOf(args.list("set")), who);
    const connection = parseConnections({ servers: { [name]: entry } }, CONNECTIONS_FILE).servers[name]!;
    for (const v of variablesOf(connection).filter((v) => !process.env[v])) {
      const value = await who?.secret((own ? undefined : k!.ask[v]) ?? v);
      if (value) keepSecret(v, value);
    }
    save({ servers: { ...file.servers, [name]: connection } });
  } finally {
    who?.leave();
  }
  console.log(`· ${name} is in the list: ${CONNECTIONS_FILE}`);
  return greet(name);
}

const sentence = (text = ""): string => {
  const first = /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim();
  return first.replace(/\s+/g, " ").slice(0, 100);
};
const takes = (t: OutsideTool): string => {
  const { properties = {}, required = [] } = t.inputSchema as { properties?: object; required?: string[] };
  return Object.keys(properties).map((p) => (required.includes(p) ? p : `[${p}]`)).join(", ");
};
/** The service's own word about its tool. Nobody checks it. */
const does = ({ annotations: a = {} }: OutsideTool): string => (a.readOnlyHint === true ? "looks" : a.readOnlyHint === false || a.destructiveHint !== undefined ? "acts" : "?");

/** Its tools, or why it cannot be asked for them. */
async function toolsOf(name: string): Promise<{ who: string; tools: OutsideTool[] }> {
  // a program is fetched at its first start, and a slow line needs its minutes
  const services = connections({ startMs: 300_000 });
  const [missing] = services.unset(name);
  if (missing) throw new ToolFailure(`${missing} is not set: stem-cell secret ${missing}   (or a line in ${ENV_FILE})`, "closed");
  try {
    return await services.with(name, async (c) => ({ who: `${c.about.name ?? name}, MCP ${c.about.version}`, tools: await c.tools() }));
  } finally {
    await services.close();
  }
}

async function greet(name: string): Promise<number> {
  let found;
  try {
    found = await toolsOf(name);
  } catch (e) {
    console.log(`❌ ${(e as Error).message}\n   it stays in the list. When that is mended: stem-cell connect try ${name}`);
    return 1;
  }
  const { tools } = read().servers[name]!;
  console.log(`✅ ${name} answers (${found.who}) and has ${found.tools.length} tool(s):`);
  for (const t of found.tools) console.log(`  ${does(t).padEnd(5)} ${t.name}(${takes(t)})${tools[t.name] ? `  ← ${[tools[t.name]!].flat().join(", ")}` : ""}\n        ${sentence(t.description)}`);
  console.log(`"looks" and "acts" are the service's own words about itself, and ? means that it says nothing.`);
  if (!Object.keys(tools).length) console.log(`Nobody may call them yet: stem-cell connect allow ${name} <tool> [--worker <cell>]`);
  return 0;
}

async function allow(file: ConnectionsFile, name: string, names: string[], worker: string | undefined): Promise<number> {
  if (!names.length) throw new Error(`which tool? stem-cell connect try ${name} shows them`);
  if (worker !== undefined && !cellNames.includes(worker)) throw new Error(`there is no worker "${worker}": stem-cell workers`);
  const there = await toolsOf(name).then((f) => f.tools, (e: Error) => e);
  if (there instanceof Error) console.log(`· the names were not checked, because it does not answer: ${there.message}`);
  else for (const n of names) if (!there.some((t) => t.name === n)) throw new Error(`${name} has no tool "${n}". It has ${there.map((t) => t.name).join(", ")}`);
  const { tools } = file.servers[name]!;
  for (const n of names) {
    const all = [...new Set([...[tools[n] ?? []].flat(), worker ?? ANYBODY])];
    tools[n] = all.length === 1 && all[0] === ANYBODY ? ANYBODY : all;
  }
  save(file);
  console.log(`✅ ${worker ?? "every worker whose manifest names it"} may call ${names.join(", ")} of ${name}. Work that has waited for this goes on within a quarter of an hour`);
  const acts = there instanceof Error || worker === COURIER ? [] : there.filter((t) => names.includes(t.name) && does(t) === "acts");
  if (acts.length) console.log(`· ${acts.map((t) => t.name).join(", ")} changes something there, and nobody is asked before. To be asked, let the courier do it: stem-cell place add <a name for it> ${name}/${acts[0]!.name} --args '{…}'`);
  return 0;
}

/** For a command that means this, and says it in its own words. */
export function letCall(server: string, tool: string, worker: string): Promise<number> {
  const file = read();
  if (!Object.hasOwn(file.servers, server)) throw new Error(`"${server}" is not connected: stem-cell connect add ${server}`);
  return allow(file, server, [tool], worker);
}

function deny(file: ConnectionsFile, name: string, names: string[], worker: string | undefined): number {
  const { tools } = file.servers[name]!;
  for (const n of names.length ? names : Object.keys(tools)) {
    const left = worker === undefined ? [] : [tools[n] ?? []].flat().filter((w) => w !== worker);
    if (left.length) tools[n] = left.length === 1 && left[0] === ANYBODY ? ANYBODY : left;
    else delete tools[n];
  }
  save(file);
  console.log(`· ${worker ?? "nobody"} may ${worker ? "not " : ""}call ${names.join(", ") || "anything"} of ${name} any more`);
  return 0;
}

function open(file: ConnectionsFile, name: string, folders: string[], how: "reads" | "writes"): Promise<number> {
  const c = file.servers[name]!;
  if (c.url !== undefined) throw new Error(`${name} is no program of this machine, and sees none of its folders`);
  if (!folders.length) throw new Error(`which folder? stem-cell connect open ${name} <folder>… [--write]`);
  c[how] = [...new Set([...(c[how] ?? []), ...folders.map((f) => resolve(f.replace(/^~(?=\/)/, homedir())))])];
  save(file);
  console.log(`· ${name} may ${how === "reads" ? "read" : "change"} ${c[how].join(", ")}`);
  return greet(name);
}

/** By the owner's own hand, so nobody is asked whether it is allowed. */
async function call(name: string, tool: string | undefined, json = "{}"): Promise<number> {
  if (!tool) throw new Error(`which tool? stem-cell connect try ${name} shows them`);
  const values = JSON.parse(json) as Record<string, unknown>;
  const said = await connections().with(name, (c) => c.call(tool, values));
  console.log(said.text);
  return said.isError ? 1 : 0;
}

function remove(file: ConnectionsFile, name: string): number {
  const { [name]: gone, ...servers } = file.servers;
  const kept = variablesOf(gone!).filter((v) => process.env[v]);
  save({ servers });
  const login = join(CONNECTIONS_FILE, "..", "..", "connections", name);
  console.log(`· ${name} is not in the list any more${kept.length ? `. ${kept.join(", ")} still stand(s) in ${ENV_FILE}` : ""}${existsSync(login) ? `. What it kept is in ${login}` : ""}`);
  return 0;
}
