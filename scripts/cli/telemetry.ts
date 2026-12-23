// `telemetry`: the runs, told to the owner's monitoring in the OpenTelemetry format (cell/src/telemetry.ts).
//
// The door and the console tell them by themselves, a few seconds after a run has ended. The command says how that is
// going, and `send` does it by hand on a machine that keeps neither open.
import { join } from "node:path";
import type { Medium } from "@stem-cell/medium";
import { TELEMETRY } from "../../cell/src/projections.js";
import { TELEMETRY_KEYS, Telemetry, telemetryConfig, type TelemetryConfig } from "../../cell/src/telemetry.js";
import type { Args } from "./args.js";
import { INSTANCE, VERSION, cellNames } from "./context.js";

const USAGE = `stem-cell telemetry                      where the runs are told, and how that is going
  stem-cell telemetry send [--since 7d]    tell what is new now; --since tells the last days once more`;

const EVERY_MS = 15_000;
const DAY = 86_400_000;
const MEMORY = join(INSTANCE, "out", "telemetry.json");

/** Read once, and then the keys leave the environment: no worker and no model tool started from here inherits them. */
const settings: { config?: TelemetryConfig; problem?: string } = (() => {
  try {
    const config = telemetryConfig(process.env, VERSION);
    return config ? { config } : {};
  } catch (e) {
    return { problem: (e as Error).message };
  } finally {
    for (const k of TELEMETRY_KEYS) delete process.env[k];
  }
})();

function teller(m: Medium, config: TelemetryConfig): Telemetry {
  return new Telemetry({ config, journal: m.journal, clock: m.clock, delivery: m.delivery, budget: m.budget, cells: () => cellNames, memoryFile: MEMORY, log: (line) => console.error(`· ${line}`) });
}

const hosts = (c: TelemetryConfig): string => [...new Set([c.traces, c.metrics].flatMap((t) => (t ? [new URL(t.url).host] : [])))].join(" and ");

/** For a process that stays. Off without an address, and a wrong setting stops nothing but the telling. */
export function keepTelling(m: Medium): () => Promise<void> {
  if (settings.problem) console.error(`⚠️  no telemetry: ${settings.problem}`);
  if (!settings.config) return async () => {};
  const t = teller(m, settings.config);
  t.startAt(m.clock.now()); // what was here before it was switched on is told only when asked: telemetry send --since
  console.log(`· telemetry goes to ${hosts(settings.config)}`);
  let last: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => void (last = t.tick()), EVERY_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await last;
    await t.tick(); // what ended in the last seconds
  };
}

export async function telemetry(m: Medium, args: Args): Promise<number> {
  const [what] = args.names;
  if (what !== undefined && what !== "send") throw new Error(`no such thing: telemetry ${what}\n  ${USAGE}`);
  if (settings.problem) throw new Error(settings.problem);
  return what === "send" ? send(m, args.text("since")) : show(m);
}

function show(m: Medium): number {
  const { config } = settings;
  const at = Telemetry.lastTaken(MEMORY);
  if (config) console.log(`it goes to ${hosts(config)}: ${[config.traces && "every run and its steps", config.metrics && "the sums once a minute"].filter(Boolean).join(", ")}${config.notes ? ", with the notes and the runs' names" : ". No prompt, no answer, no note"}`);
  else if (at === undefined) {
    console.log("off. Give the address of your collector in the environment of the door or the console (<instance>/.env for the shipped units):\n\n  OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318\n  OTEL_EXPORTER_OTLP_HEADERS=<name>=<key>        when the service wants one\n");
    return 0;
  } else console.log("this shell has no address for it, and the door or the console may have one");
  console.log(at === undefined ? "nothing was taken yet" : `last taken ${at.slice(0, 19).replace("T", " ")} UTC`);
  const last = m.journal.read({ cell: TELEMETRY, limit: 1 }).at(-1);
  if (last?.status !== "needs_human") return 0;
  console.log(`✗ since ${last.ts.slice(0, 16).replace("T", " ")} UTC: ${last.note}`);
  return 1;
}

async function send(m: Medium, since: string | undefined): Promise<number> {
  if (!settings.config) throw new Error("no address: set OTEL_EXPORTER_OTLP_ENDPOINT, for example http://localhost:4318");
  const t = teller(m, settings.config);
  if (since !== undefined) t.startAt(startOf(since, m.clock.now()), true);
  let sent = 0;
  for (;;) {
    const r = await t.tick();
    sent += r.sent;
    if (r.problem !== undefined) {
      console.error(`✗ ${r.problem}${sent ? ` (${sent} run(s) were taken before that)` : ""}`);
      return 1;
    }
    if (!r.sent) break;
  }
  console.log(`${sent} run(s) told to ${hosts(settings.config)}`);
  return 0;
}

/** "7d", "12h" or a date. */
function startOf(text: string, now: number): number {
  const ago = /^(\d+)([dh])$/.exec(text);
  const ms = ago ? now - Number(ago[1]) * (ago[2] === "d" ? DAY : 3_600_000) : Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error("--since is a number of days or hours (7d, 12h) or a date (2026-12-01)");
  return ms;
}
