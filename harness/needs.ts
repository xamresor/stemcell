#!/usr/bin/env tsx
// Which shipped workers cannot work on a bare machine — asked of their manifests, not remembered in a list.
//
// Three suites each kept a list of workers to switch off. New workers came, nobody updated the lists, and the
// suites stopped proving anything: two went red for a reason of their own, and one printed a green line over
// five checks it had skipped (found 2026-12-22). A worker says in its manifest what it needs, so the question is
// asked there.
//
//   npx tsx harness/needs.ts        one line per worker: "<name> <why>", for harness/cleanroom/cleanroom.sh
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifest, type CellManifest } from "../cell/src/manifest.js";
import { loadJson } from "../medium/src/store.js";

const isBlank = (v: unknown): boolean => v === undefined || v === null || String(v).trim() === "";

/** Declared needs only. A worker that is red for any OTHER reason stays switched on, so that the suite sees it. */
export function whyNotHere(m: CellManifest, config: Record<string, unknown>): string | undefined {
  if (m.effects.length) return `needs a grant: ${m.effects.join(", ")}`;
  if (m.health?.env?.length) return `needs a secret: ${m.health.env.join(", ")}`;
  if (m.health?.commands?.length) return `needs a program: ${m.health.commands.join(", ")}`;
  const unset = (m.health?.config ?? []).filter((key) => isBlank(config[key]));
  return unset.length ? `needs a setting: ${unset.join(", ")}` : undefined;
}

export function needingThisMachine(root: string): { name: string; why: string }[] {
  const genome = join(root, "genome");
  return readdirSync(genome)
    .filter((name) => existsSync(join(genome, name, "cell.toml")))
    .flatMap((name) => {
      const why = whyNotHere(loadManifest(join(genome, name, "cell.toml")), loadJson<Record<string, unknown>>(join(genome, name, "config.json"), {}));
      return why ? [{ name, why }] : [];
    });
}

/** The target's own word about which workers it runs. The package is not touched: that is what the layers are for. */
export function switchOff(root: string, instance: string, except: string[] = []): void {
  const dir = join(instance, "out", "config", "cells");
  mkdirSync(dir, { recursive: true });
  for (const { name, why } of needingThisMachine(root)) {
    if (!except.includes(name)) writeFileSync(join(dir, `${name}.json`), JSON.stringify({ enabled: false, _why: why }, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const { name, why } of needingThisMachine(resolve(dirname(fileURLToPath(import.meta.url)), ".."))) console.log(`${name} ${why}`);
}
