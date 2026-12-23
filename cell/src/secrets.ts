// Passwords and keys, found in a text by their value or by their shape.
//
// WHY (2026-12-23, the idea is AgentRun's redaction). An error text is written by whatever failed, and some quote the
// request: the address with the password in it, the header with the key. The journal keeps it, a page shows it, and a
// person pastes it into a chat. So nothing goes into a note, a receipt or a run record before it went through here.
//
// What a worker works WITH is not touched: a step's output and a message on the wire stay as they are.
//
// A miss leaves a password in a file, and a false alarm costs a word in a sentence. The shapes are chosen accordingly.
import type { JournalPort } from "@stem-cell/medium";
import { looksLikeSecret } from "./config.js";

const HIDDEN = "[hidden]";

/** Shorter than this a value is a port, a flag or a word, and hiding it would tear holes in every text. */
const SHORTEST = 8;

/** Each is a whole secret. */
const SHAPES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI and those who took the prefix from them
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(?:xox[abeoprs]|xapp)-[A-Za-z0-9-]{10,}/g, // Slack
  /\b\d{8,11}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, // a Telegram bot
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/g, // Stripe
  /\b(?:glpat-|hf_|npm_|whsec_)[A-Za-z0-9_-]{20,}/g, // GitLab, Hugging Face, npm, webhook secrets
];

/** The label in front is kept, because it says what was hidden. */
const LABELLED: RegExp[] = [
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/gi, // https://user:password@host
  /(\bauthorization["']?\s*[:=]\s*["']?[a-z]+\s+)[^\s"',;]+/gi,
  /(\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /([?&][\w-]*(?:key|sig|signature|secret|token|password)=)[^\s&"']+/gi,
  /(\b(?:password|passwd|pwd|secret|api[_ -]?key|(?:access|auth|refresh)?[_-]?token)["']?\s*[:=]\s*["']?)[^\s"'&,;]{8,}/gi,
];

export function hideSecrets(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= SHORTEST && looksLikeSecret(name)) out = out.replaceAll(value, HIDDEN);
  }
  for (const shape of SHAPES) out = out.replace(shape, HIDDEN);
  // a second time over the same place must not take the word "[hidden]" for the secret
  for (const labelled of LABELLED) out = out.replace(labelled, (whole, label: string) => (whole.slice(label.length).startsWith(HIDDEN) ? whole : `${label}${HIDDEN}`));
  return out;
}

/** The same journal, and no note gets into it unread, whoever wrote it: a step, the engine or the model's provider. */
export function cleanJournal(journal: JournalPort): JournalPort {
  const clean = <T extends object>(e: T): T => ("note" in e && typeof e.note === "string" ? { ...e, note: hideSecrets(e.note) } : e);
  return {
    append: (e) => journal.append(clean(e)),
    appendDtc: (e) => journal.appendDtc(e.freeze && typeof e.freeze === "object" ? { ...clean(e), freeze: clean(e.freeze) } : clean(e)),
    read: (filter) => journal.read(filter),
    readRaw: (filter) => journal.readRaw(filter),
  };
}
