// What the owner told a worker's model to do differently: one line each, in the owner's own words, read by the model
// before every answer.
//
// WHY (2026-12-23, the idea is AgentRun's standing corrections). The way to say "never again" was to edit the prompt
// inside the cartridge, and the next release took the edit away. These lines live on the owner's machine, in
// `out/config/corrections/<cell>.md`, next to the other words a machine has the last say in. No worker can write them:
// under the jail that folder is read-only (sandbox.ts), and nothing that came from outside is ever put there.
//
// They speak to the MODEL. A step that is code by now does not read them, and `stem-cell correct` says so.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hideSecrets } from "./secrets.js";

/** Every answer pays for them. Past this it is not a correction any more, it is a new prompt. */
const MOST_BYTES = 8192;

export interface Corrections {
  lines: string[];
  /** why the file cannot be used as it is, for the person who has to put it right */
  problem?: string;
}

export const correctionsFile = (instanceRoot: string, cell: string): string => join(instanceRoot, "out", "config", "corrections", `${cell}.md`);

const ITEM = /^\s*[-*]\s+(.*\S)\s*$/;

/** A character a reader does not see: the way to put words in front of a model that nobody approved. */
const UNSEEN = /\p{Cf}|[^\P{Cc}\n\r\t]/u;

function wrongWith(text: string): string | undefined {
  const unseen = UNSEEN.exec(text)?.[0];
  if (unseen) return `it holds a character that cannot be seen (U+${unseen.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")})`;
  if (hideSecrets(text) !== text) return "it holds a password or a key, and every prompt would carry it";
  const bytes = Buffer.byteLength(text);
  return bytes > MOST_BYTES ? `it has ${bytes} bytes, and ${MOST_BYTES} is the most` : undefined;
}

const read = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** What a model's answer depends on besides its prompt. A file that cannot be used is a change too: the model is not asked then. */
export const whatIsCorrected = (instanceRoot: string, cell: string): string[] => {
  const { lines, problem } = readCorrections(instanceRoot, cell);
  return problem ? [problem] : lines;
};

/** The list items of the file. Anything else in it is the person's own note. */
export function readCorrections(instanceRoot: string, cell: string): Corrections {
  const file = correctionsFile(instanceRoot, cell);
  const text = read(file);
  const wrong = wrongWith(text);
  if (wrong) return { lines: [], problem: `the owner's corrections cannot be used as they are, ${file}: ${wrong}` };
  return { lines: text.split("\n").flatMap((l) => ITEM.exec(l)?.[1] ?? []) };
}

/** Throws, and changes nothing, when the words cannot be used. Nothing older is dropped to make room: that is said instead. */
export function addCorrection(instanceRoot: string, cell: string, words: string): void {
  const line = words.replace(/\s+/g, " ").trim();
  if (!line) throw new Error("the correction is empty");
  const wrong = wrongWith(line);
  if (wrong) throw new Error(`the correction was not kept: ${wrong}`);
  const file = correctionsFile(instanceRoot, cell);
  const before = read(file);
  const after = `${before}${before && !before.endsWith("\n") ? "\n" : ""}- ${line}\n`;
  if (Buffer.byteLength(after) > MOST_BYTES) throw new Error(`there is no room for it: ${file} may hold ${MOST_BYTES} bytes — forget one first (--forget N)`);
  write(file, after);
}

/** `n` counts from 1, as they are shown. */
export function forgetCorrection(instanceRoot: string, cell: string, n: number): void {
  const file = correctionsFile(instanceRoot, cell);
  const lines = read(file).split("\n");
  const at = lines.flatMap((l, i) => (ITEM.test(l) ? [i] : []))[n - 1];
  if (at === undefined) throw new Error(`there is no correction ${n} for ${cell}`);
  write(file, lines.filter((_, i) => i !== at).join("\n"));
}

/** The prompt with the owner's words in front of it. */
export function withCorrections(prompt: string, lines: string[]): string {
  if (!lines.length) return prompt;
  return `The owner's standing corrections, one per line. Follow each one that applies to the task below.\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${prompt}`;
}
