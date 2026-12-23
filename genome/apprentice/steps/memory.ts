// What this worker keeps: the heads of the things it was told of, and how each habit stands. One file for each source.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Thing } from "./proof.js";

/** A thing, and what this worker has to do with it. */
export type Kept = Thing & {
  /** when it was first heard that it had been read */
  readAt?: string;
  /** what was asked for, and when: it is done once, and when it comes back it stays */
  asked?: { to: string; at: string };
};

export interface Habit {
  /** asked: the question waits · on: allowed · watch: "not yet", or it has lost its place · never */
  state: "asked" | "on" | "watch" | "never";
  act: string;
  since: string;
  /** how many times the owner was asked */
  times: number;
  by?: string;
  /** it was allowed once, and two of the last ones were wrong */
  lost?: boolean;
}

export interface Memory {
  things: Record<string, Kept>;
  habits: Record<string, Habit>;
  /** has the owner heard what the first look through the past has shown? */
  told?: boolean;
  /** the message that was answered last, and with what: it may come again before that has left */
  last?: { key: string; output: unknown };
}

const FILE = /^([a-z][a-z0-9-]*)\.json$/;
export const memoryFile = (cellOut: string, source: string): string => join(cellOut, `${source}.json`);

export function readMemory(cellOut: string, source: string): Memory {
  const file = memoryFile(cellOut, source);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Memory) : { things: {}, habits: {} };
}

export function writeMemory(cellOut: string, source: string, m: Memory): void {
  const file = memoryFile(cellOut, source);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(m));
  renameSync(`${file}.tmp`, file);
}

export const isSource = (name: unknown): name is string => typeof name === "string" && FILE.test(`${name}.json`);

/** Everything that is watched here. */
export const sourcesOf = (cellOut: string): string[] => (existsSync(cellOut) ? readdirSync(cellOut).flatMap((f) => FILE.exec(f)?.[1] ?? []).sort() : []);
