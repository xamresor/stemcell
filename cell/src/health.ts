// "Would I work here?" — asked of every cell before a release is switched to, and answered without
// running anything.
//
// Everything here must be cheap and offline. A probe that costs money or reaches the network makes
// deployment expensive and flaky, and a deployment gate people find flaky is a deployment gate people
// bypass. So the checks are: do the files a step names exist, are the effects it declares actually
// granted, is the backlog sane, and whatever the manifest declared — env names, config keys, paths,
// writability, binaries on PATH.
//
// v2 needed a TypeScript probes block in every cell for the one case declarations could not express:
// "does credentials.json exist inside the directory named in config". That is now `{{config.x}}`
// interpolation in a declared path, and fourteen files of plumbing went away.
import { accessSync, constants, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Connections, DeliveryPort } from "@stem-cell/medium";
import { asksModel, type CellManifest, type EffectClass } from "./manifest.js";
import { readCorrections } from "./corrections.js";
import { interpolate } from "./executors.js";
import type { StepContext } from "./steps.js";

export interface Probe {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface HealthReport {
  cell: string
  ok: boolean;
  /** a disabled cartridge is HEALTHY: it is doing exactly what this deployment asked of it */
  skipped: boolean;
  probes: Probe[];
}

export interface HealthInput {
  manifest: CellManifest;
  config: Record<string, unknown>;
  paths: StepContext["paths"];
  enabled: boolean;
  grants: EffectClass[];
  delivery?: DeliveryPort;
  /** the services this machine is connected to. Only the list is read: nobody is called */
  tools?: Pick<Connections, "whyNot">;
  /** the declared escape hatch, already loaded — health does no importing of its own */
  moduleProbe?: () => Promise<Probe> | Probe;
}

const fill = (template: string, i: HealthInput): string =>
  interpolate(template, { runId: "health", cell: i.manifest.name, workflow: i.manifest.workflow, type: "health", input: {}, state: {}, config: i.config, paths: i.paths, spent: 0 });

/** `~` is how a person writes their home in a config file; the worker expands it, so this has to as well. */
const resolveIn = (root: string, p: string): string => {
  const path = p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
  return isAbsolute(path) ? path : join(root, path);
};

function canWrite(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkCell(i: HealthInput): Promise<HealthReport> {
  const m = i.manifest;
  const probes: Probe[] = [];

  // A cartridge switched off in this deployment must not fail the gate. It ships, it does not run,
  // and its environment checks are meaningless — v2 could not land a release at all until this was
  // understood, because two cells probed a knowledge base that exists on one workstation.
  if (!i.enabled) {
    return {
      cell: m.name,
      ok: true,
      skipped: true,
      probes: [{ label: "disabled by deployment — environment checks skipped", ok: true }],
    };
  }

  // what every cell can be asked without declaring anything
  if (m.watch) {
    const p = resolveIn(i.paths.cellRoot, m.watch.module);
    probes.push({ label: "watcher: module", ok: existsSync(p), detail: p });
  }
  for (const step of m.steps) {
    if (step.module) {
      const p = resolveIn(i.paths.cellRoot, step.module);
      probes.push({ label: `step ${step.name}: module`, ok: existsSync(p), detail: p });
    }
    if (step.worker) {
      const bin = step.worker.split(/\s+/)[0] ?? "";
      probes.push({ label: `step ${step.name}: worker runtime "${bin}"`, ok: spawnSync("which", [bin]).status === 0 });
      const script = step.worker.split(/\s+/).find((a) => /\.(py|sh|js|mjs)$/.test(a));
      if (script) {
        const p = resolveIn(i.paths.cellRoot, script);
        probes.push({ label: `step ${step.name}: worker script`, ok: existsSync(p), detail: p });
      }
    }
  }

  for (const step of m.steps) {
    if (step.executor !== "tool" || !i.tools) continue;
    const [server, tool] = [fill(step.server!, i), fill(step.tool!, i)];
    // chosen by the message, so nobody can say it beforehand
    if (/\{\{/.test(server + tool)) continue;
    const why = i.tools.whyNot({ cell: m.name, server, tool, named: server === step.server && tool === step.tool });
    probes.push({ label: `tool ${server}/${tool}`, ok: why === undefined, ...(why === undefined ? {} : { detail: why }) });
  }

  if (m.steps.some(asksModel)) {
    const { lines, problem } = readCorrections(i.paths.instanceRoot, m.name);
    if (lines.length || problem) probes.push({ label: `the owner's corrections (${lines.length})`, ok: !problem, ...(problem ? { detail: problem } : {}) });
  }

  const granted = new Set(i.grants);
  const ungranted = m.effects.filter((e) => !granted.has(e));
  if (m.effects.length) {
    probes.push({
      label: `effects granted (${m.effects.join(", ")})`,
      ok: ungranted.length === 0,
      ...(ungranted.length ? { detail: `not granted: ${ungranted.join(", ")}` } : {}),
    });
  }

  if (i.delivery) {
    const max = m.health?.max_backlog ?? m.queue_limit;
    if (max !== undefined) {
      const depth = i.delivery.depth(m.name);
      probes.push({ label: `backlog ${depth}/${max}`, ok: depth <= max, ...(depth > max ? { detail: `what lies there: stem-cell queue ${m.name}` } : {}) });
    }
    const dead = i.delivery.deadCount(m.name);
    // A dead letter is not a reason to refuse a release — it is a reason for a person to look.
    if (dead > 0) probes.push({ label: `${dead} dead letter(s) waiting for a human`, ok: true });
  }

  // A declared window is checkable offline: the directory a static route sends from either exists, or
  // the page is a 400 the first time somebody clicks it. The port is deliberately NOT probed — asking
  // "is 8899 free" while the release being replaced still holds it fails the gate on a healthy machine.
  for (const r of m.serve?.routes ?? []) {
    if (r.kind !== "static" || !r.dir) continue;
    const p = resolveIn(i.paths.cellOut, fill(r.dir, i));
    probes.push({ label: `serve ${r.path} → dir`, ok: existsSync(p), detail: p });
  }

  const h = m.health;
  if (h) {
    for (const key of h.env ?? []) {
      probes.push({ label: `env ${key}`, ok: Boolean(process.env[key]) });
    }
    for (const key of h.config ?? []) {
      const v = i.config[key];
      probes.push({ label: `config ${key}`, ok: v !== undefined && v !== null && String(v).trim() !== "" });
    }
    for (const raw of h.paths ?? []) {
      const p = resolveIn(i.paths.cellRoot, fill(raw, i));
      probes.push({ label: `path ${raw}`, ok: existsSync(p), detail: p });
    }
    for (const raw of h.writable ?? []) {
      const p = resolveIn(i.paths.cellRoot, fill(raw, i));
      probes.push({ label: `writable ${raw}`, ok: canWrite(p), detail: p });
    }
    for (const raw of h.commands ?? []) {
      const bin = fill(raw, i);
      probes.push({ label: `command ${bin}`, ok: spawnSync("which", [bin]).status === 0 });
    }
    if (i.moduleProbe) {
      try {
        probes.push(await i.moduleProbe());
      } catch (e) {
        probes.push({ label: "declared health module", ok: false, detail: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  return { cell: m.name, ok: probes.every((p) => p.ok), skipped: false, probes };
}

export function renderHealth(r: HealthReport): string {
  const head = `${r.ok ? "✅" : "❌"} ${r.cell}`;
  const body = r.probes.map((p) => `    ${p.ok ? "·" : "✗"} ${p.label}${p.detail && !p.ok ? ` — ${p.detail}` : ""}`);
  return [head, ...body].join("\n");
}
