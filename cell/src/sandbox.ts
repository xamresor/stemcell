// The sandbox: the operating system keeps a cell process inside its lane.
//
// WHY (2026-12-17). Permissions were a check at boot: a cell whose declared effects the machine did not
// grant never started. That is real, and it is not enough — a step is a process with the owner's rights, so
// nothing BELOW our code stopped it from writing into a neighbour's folder, editing the deployment's own
// config, or calling out. Every agent platform we compared against that takes this seriously puts the agent
// in a container or a kernel jail. A container per cell is heavy for one small box; bubblewrap is the jail
// Flatpak uses, one binary, no daemon, no root.
//
// WHAT IT ENFORCES, under `sandbox.mode = "bwrap"` (config/organism.json or the target's out/config):
//   · the whole system read-only, a private /tmp;
//   · the shared stores in out/ writable — the queue, the journal and the ledger ARE the medium, and every
//     cell talks through them;
//   · out/config and every other cell's folder read-only — a cell cannot grant itself anything, and cannot
//     touch a neighbour's files (invariant 7 used to be a convention here; now it is a wall);
//   · its own out/cells/<name> and runs/<name> writable;
//   · for a cell that calls the model: the model's command-line tool keeps its login and history in home,
//     so those folders (and only those) are writable;
//   · territory a deployment grants a cell by name (`sandbox.writable`) writable;
//   · no network at all for a cell the deployment lists in `sandbox.offline`.
//
// WHAT IT DOES NOT, said out loud: the network is open by default, because reading the web is not yet a
// declared effect — the collectors read sites without saying so, and cutting them off by guess would break
// them. Making "reads the network" a declaration is the next step; until then `offline` is the deployment's
// explicit list. And the jail is per PROCESS: `stem-cell console`, which runs every page in one process, is
// not jailed per cell — the production shape (one process per cell, scripts/systemd) is.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadJson } from "@stem-cell/medium";

export interface SandboxPolicy {
  mode: "off" | "bwrap";
  /** cells that get no network at all */
  offline: string[];
  /** extra writable paths, per cell, granted by the deployment — territory */
  writable: Record<string, string[]>;
}

const ORGANISM = join("config", "organism.json");
const LOCAL_ORGANISM = join("out", "config", "organism.json");

/**
 * The deployment's sandbox, from the ORGANISM layers only — never the cell's own config, for the same reason
 * effect grants are not: the thing being fenced does not hold the pen. Lists add up across layers; the
 * target's `mode` has the last word.
 */
export function loadSandboxPolicy(orgRoot: string, instanceRoot?: string): SandboxPolicy {
  const out: SandboxPolicy = { mode: "off", offline: [], writable: {} };
  for (const path of [join(orgRoot, ORGANISM), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM)]) {
    if (!existsSync(path)) continue;
    const raw = loadJson<{ sandbox?: Partial<SandboxPolicy> }>(path, {}).sandbox;
    if (!raw || typeof raw !== "object") continue;
    if (raw.mode === "bwrap" || raw.mode === "off") out.mode = raw.mode;
    for (const c of Array.isArray(raw.offline) ? raw.offline : []) if (typeof c === "string" && !out.offline.includes(c)) out.offline.push(c);
    if (raw.writable && typeof raw.writable === "object") {
      for (const [cell, paths] of Object.entries(raw.writable)) {
        if (!Array.isArray(paths)) continue;
        out.writable[cell] = [...(out.writable[cell] ?? []), ...paths.filter((p): p is string => typeof p === "string" && p.startsWith("/"))];
      }
    }
  }
  return out;
}

/** Where the model's command-line tools keep their login, history and caches. Bound only when present. */
const MODEL_STATE = [".claude", ".claude.json", ".codex", ".cache", ".config/claude", ".local/state", ".local/share/claude"];

export interface JailSpec {
  cell: string;
  /** the release being run (read-only, like the rest of the system) */
  root: string;
  /** the instance: out/ and runs/ */
  instance: string;
  home: string;
  needsModel: boolean;
  offline: boolean;
  extraWritable: string[];
  /** put back read-only after the rest: a socket in it can be used and not replaced */
  extraReadable?: string[];
  /** folders this cell must not see at all; read-only is not enough, a unix socket opens through it */
  hidden?: string[];
  /** for tests; the real one is fs.existsSync */
  exists?: (p: string) => boolean;
  /**
   * Where the running node lives (the folder above bin/). When it is under home — nvm, a user install —
   * it is put back read-only after home is emptied; without it the cell could not start.
   */
  nodeDir?: string;
}

/**
 * The bubblewrap arguments, in order — order is the whole point: bubblewrap applies binds one after another,
 * so the wider writable `out/` comes first, the read-only `out/cells` over it, and the cell's own folder
 * writable over that.
 */
export function bwrapArgs(s: JailSpec): string[] {
  const out = join(s.instance, "out");
  const a = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--die-with-parent"];
  // HOME IS EMPTY (2026-12-17). Read-only was not enough: ~/.ssh, browser profiles, other projects' .env
  // files and the owner's mail tokens could all be READ by a step, and reading is how data leaves. Home
  // becomes an empty folder, and only what a cell needs is put back: the release and the node that runs
  // it (read-only), and — further down — the instance and the model tool's own state.
  const underHome = (p: string) => p !== s.home && p.startsWith(`${s.home}/`);
  // (not when the release or the instance IS the home folder: then there would be nothing left to run)
  if (s.home !== "/" && s.root !== s.home && s.instance !== s.home) {
    a.push("--tmpfs", s.home);
    for (const p of [...new Set([s.root, s.nodeDir, s.instance])].filter((x): x is string => !!x && underHome(x))) a.push("--ro-bind", p, p);
  }
  // before the instance is put in place: hiding a folder above it must not cover it
  for (const p of s.hidden ?? []) a.push("--tmpfs", p);
  a.push("--bind", out, out);
  a.push("--ro-bind", join(out, "cells"), join(out, "cells"));
  a.push("--ro-bind", join(out, "config"), join(out, "config"));
  a.push("--bind", join(out, "cells", s.cell), join(out, "cells", s.cell));
  a.push("--bind", join(s.instance, "runs", s.cell), join(s.instance, "runs", s.cell));
  if (s.needsModel) for (const rel of MODEL_STATE) a.push("--bind-try", join(s.home, rel), join(s.home, rel));
  // …and where the tool itself is found on PATH (a user install puts its launcher in ~/.local/bin)
  if (s.needsModel) a.push("--ro-bind-try", join(s.home, ".local", "bin"), join(s.home, ".local", "bin"));
  for (const p of s.extraReadable ?? []) a.push("--ro-bind", p, p);
  for (const p of s.extraWritable) a.push("--bind", p, p);
  if (s.offline) a.push("--unshare-net");
  return a;
}

/** Secrets of the engine itself that no cell process has a use for. */
const ENGINE_ONLY = ["STEM_CELL_SIGNING_KEY"];

/**
 * One `.env` feeds every unit of an instance, so a cell's process starts with the secrets of all of them.
 * A manifest already names the ones its cell needs (`[health] env`). This removes from `env` every name
 * that only OTHER manifests declare, and the engine's own. A name no manifest declares stays: it may be
 * what the model tool or the system needs, and guessing would break a working machine.
 * Returns the names removed. It cannot help where several cells share one process (`pump`, `run`).
 */
export function dropForeignSecrets(env: Record<string, string | undefined>, mine: readonly string[], all: readonly (readonly string[])[]): string[] {
  const keep = new Set(mine);
  const foreign = new Set([...all.flat(), ...ENGINE_ONLY].filter((k) => !keep.has(k)));
  const dropped: string[] = [];
  for (const k of foreign) if (env[k] !== undefined) { delete env[k]; dropped.push(k); }
  return dropped;
}
