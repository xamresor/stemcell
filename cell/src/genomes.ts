// Two genome folders: the workers that ship with the engine, and the ones that belong to this machine.
//
// WHY (2026-12-22). The engine looked for workers only in its own `genome/`, so somebody who wrote a worker
// had to put it inside our checkout. It then sat in a tree they do not own: `git pull` met their edits to the
// generated registry, and a landed release (a new folder every time) would simply not carry it over.
//
// So a worker of this machine lives with the machine's DATA: `<instance>/genome/<name>/`. That folder can be
// a git repository of its own. Nothing about it is written into the engine's tree: its lines in the routing
// table are read straight from its manifest, so there is no second generated file to go stale.
//
// Two decisions worth naming:
//   · a name the engine already ships is NOT overridden. The shipped worker keeps running, the other one is
//     reported by `health` in red — replacing a worker must never be a side effect of a folder's name;
//   · a manifest of this machine that does not parse stops that one worker, not the organism.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadManifest, type CellManifest } from "./manifest.js";
import { Registry, type AnyRegistry, type CellEntry } from "./registry.js";

export interface FoundCell {
  name: string;
  root: string;
  /** true = it lives in the instance, not in the engine's tree */
  own: boolean;
}

export interface BrokenCell {
  name: string;
  root: string;
  problem: string;
}

export const shippedGenomeDir = (orgRoot: string): string => join(orgRoot, "genome");
export const ownGenomeDir = (instanceRoot: string): string => join(instanceRoot, "genome");

function namesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "cell.toml")))
    .map((d) => d.name)
    .sort();
}

/** A checkout used as its own instance has ONE genome folder, and it is the shipped one. */
function ownNames(orgRoot: string, instanceRoot: string): string[] {
  const own = ownGenomeDir(instanceRoot);
  if (!existsSync(own)) return [];
  const shipped = shippedGenomeDir(orgRoot);
  if (existsSync(shipped) && realpathSync(shipped) === realpathSync(own)) return [];
  return namesIn(own);
}

/** Every worker of this machine, from both folders, and the ones of its own that cannot be used. */
export function findCells(orgRoot: string, instanceRoot: string): { cells: FoundCell[]; broken: BrokenCell[] } {
  const cells: FoundCell[] = namesIn(shippedGenomeDir(orgRoot)).map((name) => ({ name, root: join(shippedGenomeDir(orgRoot), name), own: false }));
  const shipped = new Set(cells.map((c) => c.name));
  const broken: BrokenCell[] = [];
  for (const name of ownNames(orgRoot, instanceRoot)) {
    const root = join(ownGenomeDir(instanceRoot), name);
    if (shipped.has(name)) {
      broken.push({ name, root, problem: `Stem Cell ships a worker named "${name}", and that one is running — rename this folder and its manifest` });
      continue;
    }
    try {
      const m = loadManifest(join(root, "cell.toml"));
      if (m.name !== name) throw new Error(`the manifest calls itself "${m.name}" — the folder and the name must agree`);
      cells.push({ name, root, own: true });
    } catch (e) {
      broken.push({ name, root, problem: e instanceof Error ? e.message : String(e) });
    }
  }
  return { cells: cells.sort((a, b) => (a.name < b.name ? -1 : 1)), broken };
}

/** Where one worker lives. The shipped folder wins, exactly as in `findCells`; unknown names point there too. */
export function cellRootOf(orgRoot: string, instanceRoot: string, name: string): string {
  const shipped = join(shippedGenomeDir(orgRoot), name);
  const own = join(ownGenomeDir(instanceRoot), name);
  return !existsSync(join(shipped, "cell.toml")) && existsSync(join(own, "cell.toml")) ? own : shipped;
}

/** One line of the routing table, from the manifest itself. */
export function entryOf(m: CellManifest): CellEntry {
  return {
    name: m.name,
    domain: m.domain,
    ...(m.workflow ? { workflow: m.workflow } : {}),
    consumes: m.consumes,
    produces: m.produces,
    cell_contract_version: m.cell_contract_version,
    ...(m.cell_version ? { cell_version: m.cell_version } : {}),
    concurrency: m.concurrency,
    ...(m.queue_limit !== undefined ? { queue_limit: m.queue_limit } : {}),
    ...(m.max_runs_per_hour !== undefined ? { max_runs_per_hour: m.max_runs_per_hour } : {}),
    steps: m.steps.map((s) => ({ name: s.name, executor: s.executor })),
    origin: "forged-local",
    ...(m.ui
      ? { ui: { tab: m.ui.tab, ...(m.ui.group ? { group: m.ui.group } : {}), ...(m.ui.icon ? { icon: m.ui.icon } : {}), ...(m.ui.order !== undefined ? { order: m.ui.order } : {}) } }
      : {}),
  };
}

/** The shipped registry file plus this machine's own manifests. Re-read when either changes, like `Registry`. */
export class OrganismRegistry implements AnyRegistry {
  private readonly shipped: Registry;
  private own: CellEntry[] = [];
  private seen = "";

  constructor(registryPath: string, private readonly orgRoot: string, private readonly instanceRoot: string) {
    this.shipped = new Registry(registryPath);
    this.readOwn();
  }

  refresh(): void {
    this.shipped.refresh();
    this.readOwn();
  }

  private readOwn(): void {
    const dir = ownGenomeDir(this.instanceRoot);
    const now = ownNames(this.orgRoot, this.instanceRoot).map((n) => `${n}:${statSync(join(dir, n, "cell.toml")).mtimeMs}`).join("|");
    if (now === this.seen) return;
    this.seen = now;
    this.own = now ? findCells(this.orgRoot, this.instanceRoot).cells.filter((c) => c.own).map((c) => entryOf(loadManifest(join(c.root, "cell.toml")))) : [];
  }

  all(): CellEntry[] {
    return [...this.shipped.all(), ...this.own];
  }
  get(name: string): CellEntry | undefined {
    return this.all().find((c) => c.name === name);
  }
  consumersOf(type: string): CellEntry[] {
    return this.all().filter((c) => c.consumes.includes(type));
  }
}

/**
 * Let files in this machine's genome folder say `import … from "@stem-cell/cell"`.
 *
 * Inside the checkout npm's workspaces answer that import; outside it nothing does. Two links in
 * `<instance>/genome/node_modules/@stem-cell/` do, and they are set again whenever they point at another
 * release, so an upgrade does not leave a worker's tests on the previous engine. Something that is not a link
 * is somebody's real install and is left alone. Best effort: inside the jail the folder is read-only, and the
 * process outside has already done this.
 */
export function linkEngine(orgRoot: string, instanceRoot: string): void {
  const own = ownGenomeDir(instanceRoot);
  const shipped = shippedGenomeDir(orgRoot);
  if (!existsSync(own) || (existsSync(shipped) && realpathSync(own) === realpathSync(shipped))) return;
  const modules = join(own, "node_modules");
  try {
    if (!existsSync(modules)) {
      mkdirSync(modules, { recursive: true });
      writeFileSync(join(modules, ".gitignore"), "*\n"); // the folder may be a git repository; this is not its content
    }
    mkdirSync(join(modules, "@stem-cell"), { recursive: true });
  } catch {
    return;
  }
  for (const pkg of ["cell", "medium"]) {
    const link = join(modules, "@stem-cell", pkg);
    const target = join(orgRoot, pkg);
    try {
      const stat = lstatSync(link, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink()) continue;
      if (stat && readlinkSync(link) === target) continue;
      if (stat) unlinkSync(link);
      symlinkSync(target, link, "dir");
    } catch {
      /* another process of this instance is doing the same thing right now, or the folder is read-only */
    }
  }
}

/** Files that hold code outside steps/ and test/. The same rule as scripts/lint-layers.ts, for one worker. */
export function codeOutsideSteps(cellRoot: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(cellRoot, rel), { withFileTypes: true })) {
      if (["node_modules", ".git", "out", "runs"].includes(e.name)) continue;
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path);
      else if (/\.(ts|js|mjs|cjs|py|sh)$/.test(e.name) && !/^(steps|test)\//.test(path)) out.push(path);
    }
  };
  walk("");
  return out.sort();
}

const NAMES_NOBODY = /\b(?:IMAP4_SSL|SMTP_SSL|POP3_SSL|FTP_TLS|starttls)\(/g;
const TURNED_OFF = /_create_unverified_context|\bCERT_NONE\b|\bcheck_hostname\s*=\s*False|\bverify\s*=\s*False|\brejectUnauthorized\b["']?\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED/g;

/** What stands between a bracket and the one that closes it. */
function inBrackets(text: string, open: number): string {
  let [i, depth] = [open + 1, 1];
  for (; i < text.length && depth > 0; i++) depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
  return text.slice(open + 1, i - 1);
}

/**
 * Connections in which the other side does not have to prove who it is, as "steps/bridge.py:252".
 *
 * WHY (2026-12-23). Python's mail and FTP libraries check no certificate unless they are handed a context, and nothing in
 * the code looks wrong: the mail gateway gave the password of the mailbox to whoever answered at that address, from its
 * first release on. A test against a fake server does not see it either, so it is looked for here.
 */
export function trustsAnybody(cellRoot: string): string[] {
  const steps = join(cellRoot, "steps");
  if (!existsSync(steps)) return [];
  return readdirSync(steps, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|js|mjs|cjs|py|sh)$/.test(f))
    .flatMap((f) => {
      const text = readFileSync(join(steps, f), "utf8");
      const bare = [...text.matchAll(NAMES_NOBODY)].filter((m) => !inBrackets(text, m.index + m[0].length - 1).includes("context"));
      const lines = new Set([...bare, ...text.matchAll(TURNED_OFF)].map((m) => text.slice(0, m.index).split("\n").length));
      return [...lines].map((line) => `steps/${f}:${line}`);
    })
    .sort();
}

/** package.json `type`, asked because a step in TypeScript outside the checkout is loaded as CommonJS without it. */
export function isModulePackage(cellRoot: string): boolean {
  try {
    return (JSON.parse(readFileSync(join(cellRoot, "package.json"), "utf8")) as { type?: string }).type === "module";
  } catch {
    return false;
  }
}
