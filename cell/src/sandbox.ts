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
//   · the whole system read-only, a private /tmp, a home that is empty and read-only;
//   · nobody outside to ask: no /run, where systemd, Docker and the desktop take orders, and no process of the owner to
//     be seen or stopped. Until 2026-12-23 `systemd-run --user` worked from inside, and started a program outside;
//   · the shared stores in out/ writable — the queue, the journal and the ledger ARE the medium, and every
//     cell talks through them;
//   · out/config and every other cell's folder read-only — a cell cannot grant itself anything, and cannot
//     touch a neighbour's files (invariant 7 used to be a convention here; now it is a wall);
//   · out/learned read-only as well, but for a worker whose job is to keep code there: what lies in it answers for the
//     models of all the others (learned.ts);
//   · its own out/cells/<name> and runs/<name> writable;
//   · no login and no key of a model or an outside service: the process outside asks them (scripts/cli/own-process.ts);
//   · territory a deployment grants a cell by name writable (`sandbox.writable`) or readable (`sandbox.readable`);
//   · no network at all for a cell the deployment lists in `sandbox.offline`.
//
// WHAT IT DOES NOT, said out loud: the network is open by default, because reading the web is not yet a
// declared effect — the collectors read sites without saying so, and cutting them off by guess would break
// them. Making "reads the network" a declaration is the next step; until then `offline` is the deployment's
// explicit list. With the network comes whatever listens on this machine without a password, the X server of a
// desktop among it. And the jail is per PROCESS. A worker runs in its own (`stem-cell pump`, `run` and `cell`), and the
// pages share one: `stem-cell console` draws them all in one process (2026-12-23), so between two pages there is no
// wall, and an `offline` page is not offline there. One process per page is the other shape (scripts/systemd).
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { loadJson } from "@stem-cell/medium";

export interface SandboxPolicy {
  mode: "off" | "bwrap";
  /** cells that get no network at all */
  offline: string[];
  /** extra writable paths, per cell, granted by the deployment — territory */
  writable: Record<string, string[]>;
  /** …and what it may only read: home is empty in the jail, so a folder of the owner's there has to be named */
  readable: Record<string, string[]>;
}

const ORGANISM = join("config", "organism.json");
const LOCAL_ORGANISM = join("out", "config", "organism.json");

/**
 * The deployment's sandbox, from the ORGANISM layers only — never the cell's own config, for the same reason
 * effect grants are not: the thing being fenced does not hold the pen. Lists add up across layers; the
 * target's `mode` has the last word.
 */
export function loadSandboxPolicy(orgRoot: string, instanceRoot?: string): SandboxPolicy {
  const out: SandboxPolicy = { mode: "off", offline: [], writable: {}, readable: {} };
  for (const path of [join(orgRoot, ORGANISM), join(instanceRoot ?? orgRoot, LOCAL_ORGANISM)]) {
    if (!existsSync(path)) continue;
    const raw = loadJson<{ sandbox?: Partial<SandboxPolicy> }>(path, {}).sandbox;
    if (!raw || typeof raw !== "object") continue;
    if (raw.mode === "bwrap" || raw.mode === "off") out.mode = raw.mode;
    for (const c of Array.isArray(raw.offline) ? raw.offline : []) if (typeof c === "string" && !out.offline.includes(c)) out.offline.push(c);
    for (const kind of ["writable", "readable"] as const) {
      for (const [cell, paths] of Object.entries(raw[kind] ?? {})) {
        if (!Array.isArray(paths)) continue;
        out[kind][cell] = [...(out[kind][cell] ?? []), ...paths.filter((p): p is string => typeof p === "string" && p.startsWith("/"))];
      }
    }
  }
  return out;
}

const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir === "/" ? dir : `${dir}/`);

export interface JailSpec {
  /** who runs in it: one worker, or all the workers whose pages one process draws */
  cells: string[];
  /** the release being run (read-only, like the rest of the system) */
  root: string;
  /** the instance: out/ and runs/ */
  instance: string;
  home: string;
  /** it keeps the code that this machine learns (`code.keep`, `code.switch`) */
  keepsCode?: boolean;
  offline: boolean;
  extraWritable: string[];
  /** put back read-only after the rest: a socket in it can be used and not replaced */
  extraReadable?: string[];
  /** folders this cell must not see at all; read-only is not enough, a unix socket opens through it */
  hidden?: string[];
  /** files that are there and stay closed: this machine's .env holds the secrets of every worker */
  unreadable?: string[];
  /** for tests; the real one is fs.existsSync */
  exists?: (p: string) => boolean;
  /**
   * Where the running node lives (the folder above bin/). When it is under home — nvm, a user install —
   * it is put back read-only after home is emptied; without it the cell could not start.
   */
  nodeDir?: string;
}

/** What every jail here has. Order matters: whatever stands under /tmp or /run is put back after it. */
const SYSTEM = [
  ...["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-ipc", "--die-with-parent"],
  ...["--tmpfs", "/tmp", "--tmpfs", "/run", "--perms", "0700", "--dir", `/run/user/${userInfo().uid}`],
];

/** Does the jail stand on this machine? It is asked to start something: an installed bubblewrap may still be forbidden by the system. */
export const canJail = (): boolean => spawnSync("bwrap", [...SYSTEM, "true"], { stdio: "ignore" }).status === 0;

/** What to say when this machine wants the jail and `canJail` answers no. */
export const NO_JAIL = `"sandbox.mode" is "bwrap" on this machine, and the jail does not stand: bubblewrap is not installed, or the system does not let it start (a container may need "nesting"). No worker runs outside of it`;

/** The folder of /run with the addresses of the servers that know the names of the network. */
function nameServers(): string[] {
  try {
    const at = dirname(realpathSync("/etc/resolv.conf"));
    return at.startsWith("/run/") ? ["--ro-bind", at, at] : [];
  } catch {
    return [];
  }
}

/**
 * The bubblewrap arguments, in order — order is the whole point: bubblewrap applies binds one after another,
 * so the wider writable `out/` comes first, the read-only `out/cells` over it, and the cell's own folder
 * writable over that.
 */
export function bwrapArgs(s: JailSpec): string[] {
  const out = join(s.instance, "out");
  const a = [...SYSTEM, ...(s.offline ? ["--unshare-net"] : nameServers())];
  // HOME IS EMPTY (2026-12-17). Read-only was not enough: ~/.ssh, browser profiles, other projects' .env
  // files and the owner's mail tokens could all be READ by a step, and reading is how data leaves. Home
  // becomes an empty folder, and only what a cell needs is put back: the release and the node that runs
  // it (read-only), and — further down — the instance. The state of the model tools was put back too, writable, and
  // that was a way out: a line in ~/.claude is run by the owner's next session. Models are asked outside now
  // (2026-12-23, medium/src/way-out.ts).
  // (not when the release or the instance IS the home folder: then there would be nothing left to run)
  const homeIsEmpty = s.home !== "/" && s.root !== s.home && s.instance !== s.home;
  if (homeIsEmpty) a.push("--tmpfs", s.home);
  const emptied = ["/tmp", "/run", ...(homeIsEmpty ? [s.home] : [])];
  for (const p of new Set([s.root, s.nodeDir, s.instance])) if (p && emptied.some((d) => p.startsWith(`${d}/`))) a.push("--ro-bind", p, p);
  // before the instance is put in place: hiding a folder above it must not cover it
  for (const p of s.hidden ?? []) a.push("--tmpfs", p);
  a.push("--bind", out, out);
  a.push("--ro-bind", join(out, "cells"), join(out, "cells"));
  a.push("--ro-bind", join(out, "config"), join(out, "config"));
  a.push(s.keepsCode ? "--bind" : "--ro-bind", join(out, "learned"), join(out, "learned"));
  // the homes of the programs that speak to outside services: their logins are kept there
  a.push("--tmpfs", join(out, "connections"));
  for (const own of s.cells.flatMap((c) => [join(out, "cells", c), join(s.instance, "runs", c)])) a.push("--bind", own, own);
  for (const p of s.extraReadable ?? []) a.push("--ro-bind", p, p);
  for (const p of s.extraWritable) a.push("--bind", p, p);
  for (const p of s.unreadable ?? []) a.push("--ro-bind", "/dev/null", p);
  // Last, because the folders above had to be made in it. An empty home that takes files loses them with the jail: a
  // worker wrote its report there, showed it as evidence, and was believed (2026-12-23). Now that is an error (`wall`).
  if (homeIsEmpty) a.push("--remount-ro", s.home);
  return a;
}

/**
 * What to add to an error of a worker in the jail, when it has run against the wall. The error names a folder which its
 * author can see on the disk; here stands how the owner opens it. (Node calls a read-only place ENOENT in a mkdir.)
 */
export function wall(cell: string, message: string, inReach: string[], jailed = process.env.STEM_CELL_SANDBOXED === "1"): string {
  const at = jailed ? /(?:\b(?:ENOENT|EROFS|EACCES)\b|\[Errno (?:2|13|30)\])[^']*'(\/[^']+)'/.exec(message)?.[1] : undefined;
  if (!at || inReach.some((d) => at === d || at.startsWith(`${d}/`))) return "";
  return `. This worker runs in a jail, and only what the owner has named is open there. In out/config/organism.json: "sandbox": {"writable": {"${cell}": ["${at}"]}}, or "readable" when it only reads`;
}

/**
 * May a model open this folder for a worker in this jail? It is asked outside, where there is more to see, so the answer
 * is: no more than the worker sees itself, and nothing with a secret of this machine in it.
 */
export function seenFrom(s: JailSpec, folder: string): boolean {
  const shut = [...(s.unreadable ?? []), ...(s.hidden ?? []), join(s.instance, "out", "connections")];
  if (shut.some((d) => within(folder, d) || within(d, folder))) return false;
  const back = [s.root, s.instance, ...(s.nodeDir ? [s.nodeDir] : []), ...(s.extraReadable ?? []), ...s.extraWritable];
  return back.some((d) => within(folder, d)) || ![s.home, "/tmp", "/run"].some((d) => within(folder, d) || within(d, folder));
}

export interface ServerJailSpec {
  /** its home, the one folder it keeps things in, its login among them */
  own: string;
  instance: string;
  home: string;
  nodeDir?: string;
  /** folders of the owner's that were named for it, to read and to change */
  reads?: string[];
  writes?: string[];
}

/**
 * The jail of a program that stands between us and an outside service (2026-12-23, medium/src/connections.ts). It is
 * somebody else's code, often fetched at its first start, and it holds a key. So it gets the system, the network and a
 * home of its own, and sees nothing of the owner's or of this instance but the folders the owner has named for it.
 */
export function serverJail(s: ServerJailSpec): string[] {
  const inside = (p: string, dir: string) => p.startsWith(`${dir}/`);
  const tools = join(s.home, ".local", "bin");
  return [
    ...[...SYSTEM, ...nameServers(), "--tmpfs", s.home],
    ...(s.nodeDir && inside(s.nodeDir, s.home) ? ["--ro-bind", s.nodeDir, s.nodeDir] : []),
    ...["--ro-bind-try", tools, tools], // where a user install puts uvx and the like
    ...(inside(s.instance, s.home) || s.instance === s.home ? [] : ["--tmpfs", s.instance]),
    ...["--bind", s.own, s.own],
    ...(s.reads ?? []).flatMap((p) => ["--ro-bind", p, p]),
    ...(s.writes ?? []).flatMap((p) => ["--bind", p, p]),
    ...["--setenv", "HOME", s.own, "--chdir", s.own],
  ];
}

/** The first of these files that stands on the disk and not in that jail. */
export function unseenBy(s: ServerJailSpec, files: string[]): string | undefined {
  const open = [s.own, join(s.home, ".local", "bin"), ...(s.nodeDir ? [s.nodeDir] : []), ...(s.reads ?? []), ...(s.writes ?? [])];
  const shut = (f: string): boolean => ["/tmp", "/run", s.home, s.instance].some((d) => within(f, d)) && !open.some((d) => within(f, d));
  return files.find((f) => shut(f) && existsSync(f));
}

const LIBRARIES = ["/usr", "/lib", "/lib64", "/nix/store", "/etc/ld.so.cache"];

/**
 * The jail of a function that a model wrote (pure.ts): the node that runs it and the libraries of the system. No file of
 * the owner's stands in it, not even read-only, no network and no environment.
 */
export function pureJail(node: string): string[] {
  return [
    ...["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--proc", "/proc", "--dev", "/dev", "--chdir", "/"],
    ...LIBRARIES.flatMap((p) => ["--ro-bind-try", p, p]),
    ...(LIBRARIES.some((p) => node.startsWith(`${p}/`)) ? [] : ["--ro-bind", node, node]),
  ];
}

/** Secrets of the engine itself that no cell process has a use for. */
const ENGINE_ONLY = ["STEM_CELL_SIGNING_KEY", "STEM_CELL_KEY"];

/**
 * One `.env` feeds every unit of an instance, so a cell's process starts with the secrets of all of them.
 * A manifest already names the ones its cell needs (`[health] env`). This removes from `env` every name
 * that only OTHER manifests declare, and the engine's own. A name no manifest declares stays: it may be
 * what the model tool or the system needs, and guessing would break a working machine.
 * Returns the names removed. Cells that share one process share what each of them declared.
 */
export function dropForeignSecrets(env: Record<string, string | undefined>, mine: readonly string[], all: readonly (readonly string[])[]): string[] {
  const keep = new Set(mine);
  const foreign = new Set([...all.flat(), ...ENGINE_ONLY].filter((k) => !keep.has(k)));
  const dropped: string[] = [];
  for (const k of foreign) if (env[k] !== undefined) { delete env[k]; dropped.push(k); }
  return dropped;
}
