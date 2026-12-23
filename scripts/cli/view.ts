// `view`: who may look at the workers' pages from their own phone or computer, and the door they look through
// (cell/src/glass.ts). They see, and can change nothing.
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { isNear, type Medium } from "@stem-cell/medium";
import { DEFAULT_VIEW_PORT, addViewer, readViewers, removeViewer, serveGlass } from "../../cell/src/glass.js";
import { Liveness, copiesOf } from "../../cell/src/liveness.js";
import { loadManifest } from "../../cell/src/manifest.js";
import { VIEW_STEP } from "../../cell/src/projections.js";
import { consolePort } from "../../cell/src/serve.js";
import type { Args } from "./args.js";
import { INSTANCE, cellNames, isOn, rootOf } from "./context.js";
import { untilStopped } from "./processes.js";

const USAGE = `stem-cell view                                          who may look, at what, until when
  stem-cell view add <name> [--pages dashboard,office] [--days 30]   a link for one person, shown once
  stem-cell view remove <name>                            the link stops working at once
  stem-cell view door [--port ${DEFAULT_VIEW_PORT}]                       open the door they look through`;

const DAY = 86_400_000;
const viewPort = (): number => Number(process.env.STEM_CELL_VIEW_PORT) || DEFAULT_VIEW_PORT;

export async function view(m: Medium, args: Args): Promise<number> {
  const [what = "list", name] = args.names;
  switch (what) {
    case "list":
      return list(m);
    case "add":
      return add(m, name, args);
    case "remove":
      if (!name || !removeViewer(INSTANCE, name)) throw new Error(`nobody called "${name ?? ""}" may look here`);
      console.log(`${name} sees nothing any more`);
      return 0;
    case "door":
      return door(m, args.number("port"));
    default:
      throw new Error(`no such thing: view ${what}\n  ${USAGE}`);
  }
}

function pageProblem(cell: string): string | undefined {
  if (!cellNames.includes(cell)) return `there is no worker "${cell}"`;
  if (!loadManifest(join(rootOf(cell), "cell.toml")).serve) return `${cell} has no page`;
  return isOn(cell) ? undefined : `${cell} is switched off here, so there is no page to look at`;
}

/** Where a phone in the same network finds this machine. Bridges of containers and virtual machines lead nowhere. */
function addressHere(): string {
  const all = Object.entries(networkInterfaces()).filter(([name]) => !/^(docker|br-|veth|virbr|vmnet|lo)/.test(name));
  const near = all.flatMap(([, rows]) => rows ?? []).filter((a) => a.family === "IPv4" && !a.internal && isNear(a.address));
  return near[0]?.address ?? "127.0.0.1";
}

const open = (): boolean => copiesOf(INSTANCE).some((c) => c.role === "view" && c.state === "alive");

function add(m: Medium, name: string | undefined, args: Args): number {
  if (!name || !/^[\p{L}\p{N}._-]{1,40}$/u.test(name)) throw new Error(`who? A name of letters and digits\n  ${USAGE}`);
  const pages = (args.text("pages") ?? "dashboard").split(",").map((p) => p.trim()).filter(Boolean);
  const problem = pages.map(pageProblem).find(Boolean);
  if (problem || !pages.length) throw new Error(problem ?? "which pages?");
  const days = args.number("days") ?? 30;
  if (!days) throw new Error("--days is how long the link works, 1 or more");
  const until = m.clock.now() + days * DAY;
  const key = addViewer(INSTANCE, name, pages, until, m.clock.now());
  // a machine behind a server with https says its address itself
  const base = (process.env.STEM_CELL_VIEW_URL ?? `http://${addressHere()}:${viewPort()}`).replace(/\/+$/, "");
  console.log(`${name} may look at ${pages.join(", ")} until ${new Date(until).toISOString().slice(0, 10)}. The link, shown this one time:\n\n  ${base}/view/${key}\n`);
  if (!open()) console.log("the door for it is not open: systemctl --user enable --now stem-cell-view, or here and now: stem-cell view door");
  return 0;
}

function list(m: Medium): number {
  const viewers = Object.entries(readViewers(INSTANCE));
  if (!viewers.length) {
    console.log(`nobody but you may look here.\n  ${USAGE}`);
    return 0;
  }
  for (const [name, v] of viewers) {
    const last = v.pages.flatMap((p) => m.journal.read({ cell: p, step: VIEW_STEP }).filter((e) => e.runId.startsWith(`view:${name}:`))).map((e) => e.ts).sort().at(-1);
    const over = Date.parse(v.until) <= m.clock.now();
    console.log(`${over ? "✗" : "·"} ${name}: ${v.pages.join(", ")} · ${over ? "ended" : "until"} ${v.until.slice(0, 10)} · ${last ? `looked last ${last.slice(0, 16).replace("T", " ")} UTC` : "has not looked yet"}`);
  }
  if (!open()) console.log("\nthe door for them is not open: stem-cell view door");
  return 0;
}

async function door(m: Medium, port: number | undefined): Promise<number> {
  const password = process.env.STEM_CELL_CONSOLE_PASSWORD;
  const glass = await serveGlass({ instanceRoot: INSTANCE, clock: m.clock, journal: m.journal, port: port ?? viewPort(), door: { port: consolePort(), ...(password ? { password } : {}) } });
  const alive = new Liveness(INSTANCE, "view", "view");
  const beat = setInterval(() => alive.beat(), 15_000);
  beat.unref();
  await untilStopped();
  clearInterval(beat);
  alive.stop();
  await glass.close();
  return 0;
}
