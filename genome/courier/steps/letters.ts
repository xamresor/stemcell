// The letters that have not left yet, and for a while the ones that have.
//
// A letter's name is a hash of the message it came with, the address and every word. So "yes" to a letter is a yes to
// these words for this address, and nothing has to be compared by eye. A second letter with the same words is another
// letter, because it came with another message.
import { createHash } from "node:crypto";
import type { StepContext } from "@stem-cell/cell";

export type Trust = NonNullable<StepContext["trust"]>;

/** Why it may leave. The receipt keeps it, and looks for the run (cell/src/receipt.ts). */
export type Approval = { by: string; at?: string; run?: string } | { rule: string };

export interface Letter {
  id: string;
  /** the message it came with */
  key: string;
  /** a name of the address book, and the address when the place leaves that to the letter */
  to: string;
  address?: string;
  subject?: string;
  text: string;
  /** whatever else a place may want */
  fields?: Record<string, unknown>;
  /** who wrote it: a worker, or the person who corrected it */
  from: string;
  /** how far its content can be relied on */
  trust?: Trust;
  /** the story it belongs to */
  trace?: string;
  /** what was decided about it when it came */
  route: "now" | "hold" | "ask";
  state: "open" | "gone" | "stopped" | "refused" | "corrected";
  at: string;
  /** a held one: when it leaves */
  due?: string;
  approved?: Approval;
  /** the message that closed it, so that the same message run again does the same again */
  closedBy?: string;
  closedAt?: string;
}

export type Content = Pick<Letter, "key" | "to" | "address" | "subject" | "text" | "fields">;

export const nameOf = (l: Content): string =>
  createHash("sha256").update(JSON.stringify([l.key, l.to, l.address ?? "", l.subject ?? "", l.text, l.fields ?? {}])).digest("hex").slice(0, 12);

/**
 * How good a writer is, by the letters to this place that a person has looked at. "Wrong" = the person had to do
 * something: correct it, refuse it, stop it. One that lay with a "stop" under it and left was perhaps never read, so it
 * says nothing.
 */
export function recordOf(letters: Letter[], from: string, to: string): { looked: number; wrong: number } {
  const looked = letters.filter((l) => l.from === from && l.to === to && l.state !== "open" && (l.route === "ask" || l.state === "stopped"));
  return { looked: looked.length, wrong: looked.filter((l) => l.state !== "gone").length };
}

/** The chance that the next one is wrong. Nobody begins at zero: a new writer is trusted half, and twenty good letters make it 1 in 22. */
export const chanceOf = ({ looked, wrong }: { looked: number; wrong: number }): number => (wrong + 1) / (looked + 2);

/** One letter in twenty is shown although nobody had to see it, or a writer that goes bad would never be found out. */
export const isSample = (id: string): boolean => parseInt(id.slice(0, 8), 16) % 20 === 0;

const DAY = 86_400_000;
/** The words go after a week; the receipt keeps those that left. How it ended stays, because it says how good its writer is. */
const WORDS_MS = 7 * DAY;
const MAX_CLOSED = 1000;

function withoutWords(l: Letter): Letter {
  const { subject: _subject, fields: _fields, ...rest } = l;
  return { ...rest, text: "" };
}

export function tidy(letters: Letter[], nowMs: number): Letter[] {
  const old = (l: Letter): boolean => l.state !== "open" && nowMs - Date.parse(l.closedAt ?? l.at) > WORDS_MS;
  const slim = letters.map((l) => (old(l) && l.text ? withoutWords(l) : l));
  const closed = slim.filter((l) => l.state !== "open");
  const drop = new Set(closed.slice(0, Math.max(0, closed.length - MAX_CLOSED)));
  return slim.filter((l) => !drop.has(l));
}
