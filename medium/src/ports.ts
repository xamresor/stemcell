// Layer 1 — the contracts, and nothing else.
//
// The medium is everything the organism needs from the world and owns none of: how a message gets
// delivered, where the journal is written, who holds the budget, what time it is, which model
// answers. Each is a port here and an implementation next door. A SQLite spool on one box, NATS
// across three, or nothing at all — the layer above cannot tell, which is the only thing that makes
// "the medium can be anything" true rather than aspirational.
//
// One rule shows up in the shape of every port: **the medium does not know the message format.**
// v2's bus parsed the envelope to find the idempotency key, which quietly made the wire an expert on
// the wire format — so the day the envelope became an A2A task, the bus needed editing. Here the
// caller hands over the two fields delivery actually needs (a dedupe key and a type to index) plus
// an opaque body. The bus never parses anything, and never has an opinion about what it carries.

import type { ToolAnswer } from "./mcp-client.js";

/** A message as the wire sees it: two fields it must index, and a body it must not read. */
export interface Wire {
  /** dedupe key — one application per (cell, key), however many deliveries (invariant 5) */
  idemKey: string;
  /** the routing type; stored so a human can query the spool, never used to decide a recipient */
  type: string;
  /** opaque to the medium */
  body: string;
}

/** A message that could have been taken since then, and that nobody has taken. */
export interface Untaken {
  type: string;
  idemKey: string;
  /** clock ms */
  sinceMs: number;
}

/** A message that lies in the queue and that nobody works on. */
export interface Lying {
  seq: number;
  type: string;
  idemKey: string;
  /** clock ms */
  createdMs: number;
  /** how often it was tried already */
  attempts: number;
}

export interface Claimed {
  seq: number;
  toCell: string;
  body: string;
  attempts: number;
}

/**
 * Delivery: claim with a lease, dedupe exactly once, retry at least once, bury what keeps killing
 * workers. A wire — never routing. Who receives an envelope is decided one layer up by
 * produces[] ∩ consumes[], and no implementation of this port is allowed to have an opinion.
 */
export interface DeliveryPort {
  /**
   * false when deduped: this (cell, idemKey) was already accepted. With `afterMs` nobody is offered it before that
   * time has passed: a reminder in a day, a letter in five minutes. It lies in the store until then and costs nothing.
   */
  enqueue(toCell: string, msg: Wire, afterMs?: number): boolean;
  isDuplicate(toCell: string, idemKey: string): boolean;
  /** How long a claim is good for. A holder that needs longer calls `renew` before this runs out. */
  readonly leaseMs: number;
  /** The oldest message ready to be worked on — or, with `idemKey`, that one message if it is ready. */
  claimNext(cell: string, idemKey?: string): Claimed | undefined;
  /** The cells that have a message to work on right now. Claims nothing: it is for whoever starts the workers. */
  ready(): string[];
  /**
   * Calls `wake` when a message has come or its time has changed, whichever process did it: a sleeper need not come and
   * look. One change may ring twice, so `wake` asks `ready`. What becomes due with time does not ring, see `nextDueMs`.
   * Returns how to stop listening.
   */
  onWork(wake: () => void): () => void;
  /** When the next message becomes ready by itself, clock ms: a reminder, another try, a claim whose holder has died. */
  nextDueMs(): number | undefined;
  /** The oldest message that this cell could take and does not, while it is at no other one: a healthy cell leaves none. */
  untaken(cell: string): Untaken | undefined;
  /** Why nobody is offered anything at all right now, while that is so. */
  paused?(): string | undefined;
  /**
   * Settle a claim. `attempts` is the FENCE and it is not optional in spirit: pass what `claimNext` gave
   * you, and the store applies the update only if that is still the claim it is holding.
   *
   * Without it, a copy that went slow — its lease expired, another copy reclaimed the message and is
   * working on it right now — comes back and marks the work done. Two copies then believe they own one
   * message, and the second one's result is written over a job somebody else is still doing. Returns false
   * when the claim was stale, which the caller must treat as "this is no longer mine" rather than ignore.
   */
  complete(seq: number, attempts?: number): boolean;
  /** Same fence. `stale` means another copy owns this message now, so this failure is not news. */
  fail(seq: number, attempts?: number): "retry" | "dead" | "stale";
  /** Still working: the lease starts again from now. False = another copy owns the message already. */
  renew(seq: number, attempts: number): boolean;
  /**
   * Not now. The message goes back and is offered again after `delayMs`, and NO attempt is used: a cell
   * that has reached its hourly limit or its budget did not fail, and work that waits its turn must never
   * end up among the dead letters. Same fence as `complete`.
   */
  defer(seq: number, attempts: number, delayMs: number): boolean;
  /** pending + processing — backpressure reads this against queue_limit. What waits for its own time is no backlog */
  depth(cell: string): number;
  /** Messages that wait for a time they were given, and the time of the first one. */
  waiting(cell: string): { count: number; nextMs?: number };
  /** The cells that owe anything: lying, in work, or waiting for its time. Also those that are switched off or gone. */
  holding(): string[];
  /** What lies there and is nobody's yet, oldest first. Not what is in work, nor what waits for a time it was given. */
  lying(cell: string): Lying[];
  /**
   * A person does not want these done any more. Returns the ones that were still lying: what somebody has taken since
   * `lying` was asked stays his. They stay in the store like the settled ones, so a repeat does not bring them back.
   */
  drop(cell: string, seqs: number[]): number[];
  /** Messages given up after every try: all of them, or those that came after `sinceMs`. */
  deadCount(cell: string, sinceMs?: number): number;
  recordOutput(fromCell: string, msg: Wire): void;
  lastOutputSeq(fromCell: string): number;
  outputsSince(fromCell: string, sinceSeq: number): { seq: number; body: string }[];
  /** forget settled history, done or dropped; must never touch pending, processing or dead */
  prune(cutoffMs: number): { messages: number; outputs: number };
  close(): void;
}

/** One line per step, append-only. Every projection reads this; nothing reads a cell's own files. */
export interface StepEvent {
  ts: string;
  runId: string;
  /** a later attempt: the key of the message, which was the name of the first one */
  key?: string;
  cell: string;
  step: string;
  executor: string;
  ms: number;
  outputHash: string;
  /** absent in pre-status logs, which only recorded successes — read as "ok".
   *  "skipped" is its own fact since 2026-08-18: a step whose declared precondition did not hold never
   *  ran, and calling that "ok" would let a cost report invent work that did not happen. */
  status?: "ok" | "failed" | "needs_human" | "skipped";
  /** what the step ACTUALLY cost, never the cap it was allowed (invariant 9) */
  costUsd?: number;
  /** the price is not known, and this much was taken from the budget for it */
  countedUsd?: number;
  /** a subscription paid: no dollars, which is not the same as free */
  onPlan?: boolean;
  tokens?: ModelTokens;
  /** which model answered, as its maker calls it, and whose it is ("anthropic", "ollama") */
  model?: string;
  provider?: string;
  note?: string;
  shadowMatched?: boolean;
  /** the model's answer is one that must not get lost, and the code has given another one */
  lost?: boolean;
  replayed?: boolean;
  [k: string]: unknown;
}

/**
 * What a projection may ask the journal for.
 *
 * `since` and `limit` are optional and they matter: every projection cares about recent history, and a
 * journal that can only be read whole makes each of them O(everything). Measured before they existed:
 * the organism view took 48 ms over a thousand events, 141 ms over ten thousand and 1758 ms over a
 * hundred thousand, because it read and parsed the entire log once per cell.
 *
 * An implementation may ignore them and stay correct — reading more than was asked for is never wrong,
 * only slow — which is what lets the file journal remain a plain greppable file.
 */
export interface JournalFilter {
  cell?: string;
  step?: string;
  /** ISO timestamp; events strictly older than this may be left out */
  since?: string;
  /** only lines whose JSON holds this piece of text, like a name in its quotes; whoever asks looks at the lines again */
  holds?: string;
  /** at most this many, MOST RECENT first in effect — the tail is what projections want */
  limit?: number;
}

export interface JournalPort {
  append(e: Omit<StepEvent, "ts">): void;
  /** what is no step and says so with its `kind`: "dtc" = a trouble code, "run" = a run that has ended */
  appendDtc(e: Record<string, unknown>): void;
  /** the steps, and nothing that has a `kind` */
  read(filter?: JournalFilter): StepEvent[];
  readRaw(filter?: JournalFilter): StepEvent[];
}

/** What a hold looks like to its owner. The pool is conserved: two cells cannot promise one euro. */
export interface BudgetHold {
  holdId: string;
  owner: string;
  capUsd: number;
}

/**
 * A model's price is known only after the call, so the flow is authorize(cap) → capture(actual).
 * authorize() returning null IS the brake: the caller goes to anabiosis, it does not "try anyway".
 */
export interface BudgetPort {
  setLimit(usd: number): void;
  limit(): number;
  /** what the tools named as their price. Calls with no known price are in `assumed`, never hidden in here */
  spent(): number;
  remaining(): number;
  authorize(owner: string, capUsd: number, lifeMs?: number): BudgetHold | null;
  capture(holdId: string, actualUsd: number): void;
  /** the call never happened — the whole cap returns to the pool */
  release(holdId: string): void;
  /** the call started and nobody knows what it cost — the whole cap stays taken */
  assume(holdId: string): void;
  /** this owner's holds that nobody settled: whoever made them died in the middle of the call */
  unsettled(owner: string): string[];
  /** how much is taken for calls whose price nobody knows */
  assumed(): number;
  /** the limit for any 24 hours, when this instance has one */
  dayLimit?(): number | undefined;
  /** why `authorize` would refuse this sum now, in words for the person who can change it */
  whyNot?(capUsd: number): string | undefined;
  close(): void;
}

export interface KeptStep {
  step: string;
  body: string;
  /** when it was written, clock ms */
  at: number;
}

/**
 * What an unfinished message has already got done, so that whoever takes it over goes on instead of starting again.
 * Bodies are opaque here. Optional in a medium: without it every run starts from its first step.
 */
export interface ProgressPort {
  read(cell: string, key: string): KeptStep[];
  write(cell: string, key: string, step: string, body: string): void;
  /** keeps it only when nothing is kept for this step yet; false = somebody was first */
  add(cell: string, key: string, step: string, body: string): boolean;
  /** everything about this message, or only these steps */
  remove(cell: string, key: string, steps?: string[]): void;
  prune(cutoffMs: number): number;
  close(): void;
}

/** Time is injected, never ambient — otherwise a retry, a lease and a test all disagree. */
export interface ClockPort {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface ModelCall {
  prompt: string;
  /** the adapter must kill the call at this ceiling; exceeding it is an enforcement bug */
  capUsd: number;
  model?: string;
  cwd?: string;
  /** at least so much time, when the call needs more than the machine gives every call; see `timeFor` */
  timeoutMs?: number;
  /**
   * Tools the model may use during this call, from MODEL_TOOLS. Absent or empty = NONE: the model answers
   * from the prompt and touches nothing. A step asks for them in its manifest (`tools = [...]`).
   */
  tools?: string[];
  /**
   * Folders the read tools may look into, besides `cwd`. With no user settings loaded, a read outside
   * these is refused by the CLI itself (measured 2026-12-17), so this list IS the model's reach on disk.
   */
  readDirs?: string[];
  /**
   * Tools of outside services (MCP) this call may use, by full name — "mcp__atlassian__getJiraIssue" —
   * and the file that says how to reach those services. Both or neither. The file is the DEPLOYMENT's
   * (out/config/mcp/<cell>.json); a cell names the tools it wants, the machine decides whether they exist.
   */
  mcpTools?: string[];
  mcpConfig?: string;
  /** whoever asked is gone: the adapter ends the call, because nobody will read the answer */
  signal?: AbortSignal;
}

/** How long an adapter waits: what the machine gives every call, or more, when this one has asked for more. */
export const timeFor = (c: ModelCall, machineMs: number): number => Math.max(c.timeoutMs ?? 0, machineMs);

/**
 * The shipped workers name Claude's models ("haiku", "sonnet"), and no other maker's tool knows those. There such a
 * name says nothing, and so does an empty one: the machine's own choice is used.
 */
export const notClaude = (model: string | undefined): string | undefined => (model && !/^(?:claude-|(?:haiku|sonnet|opus|fable)$)/.test(model) ? model : undefined);

/**
 * The only tools a model step can be given: reading. Nothing that writes, runs a command or reaches the
 * network is on offer — what a step produces is its ANSWER, and code steps act on it after checking it.
 */
export const MODEL_TOOLS = ["Read", "Glob", "Grep"] as const;

/** Tokens as the tool counted them: the only measure of size where a subscription pays. */
export interface ModelTokens {
  input: number;
  cachedInput?: number;
  output: number;
}

export interface ModelResult {
  text: string;
  /** the model that answered, as the service names it. Absent = the tool did not say */
  model?: string;
  /**
   * What it actually cost. ABSENT = the tool did not say, and that is not zero: the whole cap stays taken. Recording
   * the cap here as if it were the price is the bug that made a $2.95 run look like $2.00.
   */
  costUsd?: number;
  /** a subscription pays for this call, so `costUsd` is 0 and a report says "on plan", not "free" */
  onPlan?: boolean;
  tokens?: ModelTokens;
  /** true = the tool could read files or services by itself, whatever the step declared */
  readOutside?: boolean;
}

/**
 * A model call that gave no answer, with the one thing only the adapter can know: what it cost anyway.
 *
 * `costUsd: 0` — nothing was sent, or a subscription pays. A number — the tool failed and still named its price.
 * Absent — it was cut after it had started, and nobody knows. Any other error an adapter throws reads as absent.
 */
export class ModelFailure extends Error {
  readonly costUsd?: number;
  readonly onPlan?: boolean;
  /** the provider asks to wait: its limit is reached or it is overloaded. The work did not fail; ask again after this. */
  readonly retryAfterMs?: number;
  /** asking again would end the same way and cost the same: a person has to change something first */
  readonly askPerson?: boolean;

  constructor(message: string, o: { costUsd?: number; onPlan?: boolean; retryAfterMs?: number; askPerson?: boolean; cause?: unknown } = {}) {
    super(message, o.cause !== undefined ? { cause: o.cause } : undefined);
    this.name = "ModelFailure";
    if (o.costUsd !== undefined) this.costUsd = o.costUsd;
    if (o.onPlan !== undefined) this.onPlan = o.onPlan;
    if (o.retryAfterMs !== undefined) this.retryAfterMs = o.retryAfterMs;
    if (o.askPerson) this.askPerson = true;
  }
}

export interface ModelPort {
  name: string;
  /** whose model it is, for a report: "anthropic", "openai", "ollama", or the address of the service */
  readonly provider?: string;
  /** true = a subscription pays, known before the call — so a call cut by a crash cost no dollars either */
  readonly onPlan?: boolean;
  /** it runs on the owner's own hardware: free, and two at once only slow each other down */
  readonly own?: boolean;
  call(c: ModelCall): Promise<ModelResult>;
}

/** What a report says about a model, and what is known of it before it is asked. */
export type ModelFace = Pick<ModelPort, "name" | "provider" | "onPlan" | "own">;

/** The models this machine is connected to, by the names its owner gave them. */
export interface ModelsPort {
  /** the one that answers when a worker's owner said nothing else */
  readonly default?: string;
  names(): string[];
  port(name: string): ModelPort | undefined;
}

export interface ToolCall {
  /** the worker that asks */
  cell: string;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  /** true = the tool stands by name in the worker's manifest, so whoever read the manifest has seen it */
  named: boolean;
}

/** The tools of outside services, as this machine's owner connected them and allowed them. */
export interface ToolsPort {
  /** Throws a `ToolFailure`, which says whether anything can have happened (mcp-client.ts). */
  call(c: ToolCall): Promise<ToolAnswer>;
  /** lets go of the servers it has started */
  close?(): Promise<void>;
}

/** A function in JavaScript that somebody else wrote, and the questions it is to answer. */
export interface PureCall {
  /** a module whose default export takes one question */
  source: string;
  questions: unknown[];
}

/**
 * One for each question, in their order. `failed`: the function threw, or gave something that is no answer. `ran`: which
 * parts of the source this question went through, as places in the text: from, to, from, to …
 */
export type PureAnswer = { said: unknown; ran: number[] } | { failed: string };

/**
 * Runs a function that a model wrote, with nothing around it but its question: no files, no network, no clock. Rejects
 * when it cannot be run at all, which says nothing about the function when this machine has no jail for it.
 */
export interface PurePort {
  answer(c: PureCall): Promise<PureAnswer[]>;
}

/** Everything the layer above may reach for. A cell constructs none of it. */
export interface Medium {
  delivery: DeliveryPort;
  journal: JournalPort;
  budget: BudgetPort;
  clock: ClockPort;
  model?: ModelPort;
  models?: ModelsPort;
  progress?: ProgressPort;
  tools?: ToolsPort;
  /** for the code that a machine has learned from its model's answers. Absent = such code is not run here */
  pure?: PurePort;
}
