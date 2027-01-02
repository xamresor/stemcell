// Layer 2, assembled. This is the file that is the same for every cell in the world.
//
// The one thing to understand here is that there is ONE way in. A message claimed from the wire and
// a call with parameters both end up in `deliver`, because `invoke` builds an envelope and enqueues
// it exactly like anyone else would. So the run record, the budget hold, the idempotency check, the
// throttle and the evidence verdict cannot differ by which door you came through, and nobody can slip
// past the rules by choosing the convenient one. With no bus present the medium's delivery is an
// in-memory queue, and this file does not know or care.
//
// The second thing: a cell contains no code, so emission has to be a consequence of the manifest.
// A run that ends ok emits what the manifest says the cell produces — one declared type gets the
// last step's output; several are chosen by the step itself returning `emit`. A type that is not in
// produces[] is refused, because an undeclared emission is a wire nobody could have drawn.
import { cellRootOf } from "./genomes.js";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { EffectClass } from "./manifest.js";
import { EFFECT_MEANS, actsOnce, loadManifest, type CellManifest, type MediumPort } from "./manifest.js";
import type { Claimed, Medium, ModelPort, StepEvent } from "@stem-cell/medium";
import { ownersModel, goalOf, loadLayeredConfig, loadDeploymentGrants, loadPolicy, loadTrustCarry, configLayers, type ConfigLayers, type Goal, type Policy } from "./config.js";
import { makeAiExecutor, makeCodeExecutor, makeMaintainExecutor, makeToolExecutor, BudgetRefused, NotForAPage, type ModuleLoader } from "./executors.js";
import { ClaimLost, runSteps, signatureOf, type EngineOptions, type Executors, type RunOutcome, type StepContext, type StepFn, type StepOutcome } from "./steps.js";
import { RunStopped } from "./diagnostics.js";
import { Unavailable, Wait } from "./wait.js";
import { Progress, folderDigest } from "./progress.js";
import { CaseStore } from "./cases.js";
import { readCorrections, whatIsCorrected, type Corrections } from "./corrections.js";
import { cleanJournal, hideSecrets } from "./secrets.js";
import { spendFields, usd, type TotalSpend } from "./spend.js";
import { writeRunRecord } from "./records.js";
import { writeReceipts } from "./receipt.js";
import { runLines, writeRunLine } from "./run-line.js";
import { fanOut, type FanOut } from "./routing.js";
import { StaticRegistry, type AnyRegistry } from "./registry.js";
import { low, worst, type TrustLabel } from "./trust.js";
import { makeEnvelope, payloadOf, idemOf, runOf, sourceOf, traceOf, trustOf, typeOf, type Envelope, type Evidence } from "./envelope.js";
import { CONNECTION_SOURCE, MODEL_SOURCE, MONEY_STEP, hourIsFull } from "./projections.js";
import { makeCodeKeeper, makeObserveExecutor } from "./observe.js";
import type { Asked, SchoolDeps } from "./lesson.js";
import { checksOf, hasDrifted, type Quarantine } from "./canary.js";
import { answerByCode, learnedOf, settle, withLearned, type InUse } from "./learned.js";
import { isPastTick } from "./pulse.js";
import { BUSY_LIMIT_MS } from "./liveness.js";
import { loadScheduledTypes } from "./schedule.js";

export interface OpenOptions {
  /** genome/<name>/ — the cell's own directory */
  cellRoot: string;
  /** where config/organism.json lives; defaults to two levels above the cell root */
  orgRoot?: string;
  /** where this deployment's DATA lives; defaults to orgRoot */
  instanceRoot?: string;
  medium: Medium;
  /** absent = a registry containing only this cell, so a lone cell still routes correctly */
  registry?: AnyRegistry;
  /** the deployment's effect allowlist. Absent means an empty allowlist, not a free pass. */
  grants?: EffectClass[];
  loadModule?: ModuleLoader;
  quarantine?: Quarantine;
  confirmAfter?: number;
  replayPath?: string;
  /** accept an envelope whose type this cell does not consume — for tests and one-off runs */
  allowOrphan?: boolean;
  /** override what the schedule announces; absent = read from config/schedule.json */
  scheduledTypes?: string[];
  /** does anybody wait for this process? Absent = only this worker's own queue is looked at (StepContext.hurry) */
  hurry?: () => boolean;
}

/**
 * The one type that never travels.
 *
 * A page is not woken by the wire. Its snapshot happens when the door opens, its render happens when
 * somebody asks, and its watch interval belongs to the door too — so a cell that only draws itself
 * consumes NOTHING, and a generic `task.ops.tick` that six pages listened to was a type meaning "something
 * happened somewhere", which is how eight cells ended up woken by one envelope.
 *
 * But a run still needs an envelope: that is what carries the record, the budget hold, the throttle and the
 * idempotency check, and there is exactly one way in (LAYERS R1). So the door builds one with this type.
 * No manifest may consume it, nothing fans it out, and it cannot reach another cell — it is a cell being
 * asked to redraw itself, spelled in the only vocabulary the runtime has.
 */
export const SELF_TYPE = "serve.self";

/** How long a message that met a limit waits before it is offered again. */
const DEFER_MS = 60_000;

/** How many messages one pass of the queue may put back; the next pass goes on from there. */
const MAX_PUT_BACK = 100;

/** The longest one run may keep renewing its lease. Past this it counts as hung and another copy may take over. */
export const MAX_HOLD_MS = BUSY_LIMIT_MS;

type Claim = Pick<Claimed, "seq" | "attempts">;

/** What it took is what THIS try took: a step taken over from an earlier try was paid for there. */
export interface Receipt extends TotalSpend {
  runId: string;
  /** `refused` is not a failure: the cell was asked for something it will not do right now */
  status: "ok" | "failed" | "needs_human" | "refused";
  steps: StepOutcome[];
  evidence: string[];
  recordPath?: string;
  emitted: FanOut[];
  /** the label this run ended with, which is what its messages carry */
  trust?: TrustLabel;
  /** refused for now: the message is back in the queue, no attempt used */
  deferred?: boolean;
  /** the lease expired while this ran: another copy owns the message, so nothing was announced */
  staleClaim?: boolean;
  error?: string;
}

/**
 * Which model answers this worker. The owner's word for it wins when it names an entry of the machine's list. Otherwise
 * the machine's own choice answers, and the name in the worker's settings goes along as a hint: the same program may
 * know a smaller model by it, and another maker's program drops it.
 */
function modelFor(medium: Medium, instanceRoot: string, cell: string, config: Record<string, unknown>): { port: ModelPort; hint?: string } | undefined {
  const named = medium.models?.port(ownersModel(instanceRoot, cell) ?? "");
  if (named) return { port: named };
  return medium.model && { port: medium.model, ...(typeof config.model === "string" && config.model ? { hint: config.model } : {}) };
}

/** What a step may return to choose its own emission when the cell produces several types. */
interface EmitRequest {
  type: string;
  payload?: Record<string, unknown>;
  evidence?: Evidence[];
  /**
   * The DOMAIN's identity for this piece of work, when it has one.
   *
   * By default an emission is keyed from the cause, so re-running the same envelope does not
   * double-apply downstream. That is right for machinery and wrong for a domain: two different chat
   * messages both asking for the spec of PROJ-1234 are one spec, and only the genome knows that. So a
   * step may name the key — and nothing else about the envelope, because everything else about
   * identity is layer 2's.
   */
  idempotency_key?: string;
  /** not now: whoever takes it is offered it when this has passed. The only way to send something to itself */
  after_ms?: number;
  /**
   * Which story this goes on with, when that is not the story of the message that woke the worker: a person answers
   * today what was asked yesterday. Only one that this worker has been part of; any other is ignored.
   */
  trace?: string;
}

/** A worker that keeps sending itself "at once" would be a loop with no brake. */
const MIN_NOTE_MS = 1000;

export class Cell {
  /** the model this worker asks, chosen once when it is opened */
  private readonly brain: ReturnType<typeof modelFor>;
  /** Is the model's provider answering? Absent where the medium has no model */
  private readonly wait: Wait | undefined;
  /** what a run of this cell is made from besides its message; read when the first run asks for it */
  private madeFrom: string[] | undefined;
  private readonly cases: CaseStore;

  private constructor(
    readonly manifest: CellManifest,
    readonly config: Record<string, unknown>,
    readonly layers: ConfigLayers,
    readonly paths: StepContext["paths"],
    private readonly medium: Medium,
    private readonly registry: AnyRegistry,
    private readonly opts: OpenOptions,
    /**
     * The thresholds this instance was TOLD — window sizes, confirmation counts, the inbox display
     * window. Read once at boot from `config/organism.json`, then handed to every module that used to
     * carry its own `?? 2`. See `Policy` in config.ts.
     */
    readonly policy: Policy,
    /** when code that was learned here is good enough to answer alone: the owner's word for this worker (config.ts) */
    readonly goal: Goal,
    /** what this instance announces on a timer — see OrganismView.scheduled */
    readonly scheduledTypes: string[],
    /** may what this cell emits keep the label of its run? The manifest asks, the deployment answers */
    private readonly carriesTrust: boolean,
  ) {
    this.brain = modelFor(medium, paths.instanceRoot, manifest.name, config);
    this.wait = this.brain && new Wait(medium.journal, medium.clock, MODEL_SOURCE, [this.brain.port.name, this.brain.hint].filter(Boolean).join("/"));
    this.cases = new CaseStore(paths.cellOut, medium.clock);
    this.cases.forgetOld();
  }

  /**
   * The boot gate. It refuses rather than warns, on purpose: a cell that starts anyway and only
   * complains is a cell whose declaration nobody trusts.
   */
  static async open(o: OpenOptions): Promise<Cell> {
    const cellRoot = resolve(o.cellRoot);
    const orgRoot = resolve(o.orgRoot ?? join(cellRoot, "..", ".."));
    const instanceRoot = resolve(o.instanceRoot ?? orgRoot);
    const manifest = loadManifest(join(cellRoot, "cell.toml"));

    // Configuration comes FIRST, before the gates, because whether this deployment even runs the
    // cartridge changes which gates apply. v2 got this order wrong the other way round and could not
    // land a release at all: two cells demanded an environment that exists on one workstation.
    const layers = configLayers(orgRoot, cellRoot, manifest.name, instanceRoot);
    const config = loadLayeredConfig<Record<string, unknown>>(orgRoot, cellRoot, {}, { cellName: manifest.name, instanceRoot });
    const enabled = config.enabled !== false;

    // invariant 10: effects are default-deny. An empty allowlist grants nothing — and the allowlist
    // comes from the DEPLOYMENT, never from the cell's own config.json, because a cartridge that can
    // grant itself the right to send mail is the app-store permission problem with extra steps.
    //
    // A cartridge switched off here needs nothing granted: it ships, it does not run. The grant is
    // demanded at the moment someone enables it, which is also the moment a person is present to
    // decide — exactly where that decision belongs.
    if (enabled) {
      const granted = new Set<EffectClass>((o.grants ?? loadDeploymentGrants(orgRoot, instanceRoot)) as EffectClass[]);
      const missing = manifest.effects.filter((e) => !granted.has(e));
      if (missing.length) {
        // the first thing a new owner reads of a worker that did not start, so it says what is wanted and what to do
        const wants = missing.map((e) => `${manifest.health?.ask?.[e] ?? EFFECT_MEANS[e]} (${e})`);
        throw new Error(`${manifest.name} waits for your yes: it wants to ${wants.join(", and to ")}. Say yes with: stem-cell on ${manifest.name}`);
      }

      // a cell may only reach for what it declared, and only for what this medium actually has
      const available = new Set<MediumPort>(["delivery", "journal", "budget", "clock", ...(o.medium.model ? (["model"] as const) : []), ...(o.medium.tools ? (["tools"] as const) : [])]);
      const unmet = manifest.needs.filter((n) => !available.has(n));
      if (unmet.length) throw new Error(`${manifest.name}: this medium provides no ${unmet.join(", ")} (declared in needs)`);
    }

    const paths = {
      cellRoot,
      instanceRoot,
      cellOut: join(instanceRoot, "out", "cells", manifest.name),
      cellRuns: join(instanceRoot, "runs", manifest.name),
    };
    mkdirSync(paths.cellOut, { recursive: true });

    const registry =
      o.registry ??
      new StaticRegistry([
        {
          name: manifest.name,
          domain: manifest.domain,
          workflow: manifest.workflow,
          consumes: manifest.consumes,
          produces: manifest.produces,
          cell_contract_version: manifest.cell_contract_version,
        },
      ]);

    return new Cell(
      manifest,
      config,
      layers,
      paths,
      { ...o.medium, journal: cleanJournal(o.medium.journal) },
      registry,
      { ...o, orgRoot, instanceRoot, cellRoot },
      loadPolicy(orgRoot, instanceRoot),
      goalOf(orgRoot, instanceRoot, manifest.name),
      o.scheduledTypes ?? loadScheduledTypes(orgRoot, instanceRoot),
      // the name in the manifest is the cell's own word, so the folder has to say the same
      manifest.trust === "carry" && basename(cellRoot) === manifest.name && loadTrustCarry(orgRoot, instanceRoot).includes(manifest.name),
    );
  }

  /** Is this cartridge switched on in this deployment? A shipped default; the target has the last word. */
  get enabled(): boolean {
    return this.config.enabled !== false;
  }

  /**
   * Is a cartridge switched on in THIS deployment? Answered from the same layered config the cartridge
   * itself would boot with, so a page cannot disagree with the boot gate about what runs here.
   */
  deploymentRuns(name: string): boolean {
    if (name === this.manifest.name) return this.enabled;
    const orgRoot = this.opts.orgRoot ?? resolve(join(this.paths.cellRoot, "..", ".."));
    const cellRoot = cellRootOf(orgRoot, this.paths.instanceRoot, name);
    if (!existsSync(cellRoot)) return true; // not on disk here: nothing to be switched off
    const cfg = loadLayeredConfig<{ enabled?: boolean }>(orgRoot, cellRoot, {}, { cellName: name, instanceRoot: this.paths.instanceRoot });
    return cfg.enabled !== false;
  }

  /**
   * Put an envelope in this cell's queue. Refused when the backlog is already at queue_limit —
   * backpressure is a legal answer, and silently growing a queue is how a small outage becomes a
   * large bill.
   */
  offer(env: Envelope): { accepted: boolean; reason?: string } {
    const limit = this.manifest.queue_limit;
    if (limit !== undefined && this.medium.delivery.depth(this.manifest.name) >= limit) {
      return { accepted: false, reason: `backlog at queue_limit (${limit})` };
    }
    const accepted = this.medium.delivery.enqueue(this.manifest.name, { idemKey: idemOf(env), type: typeOf(env), body: JSON.stringify(env) });
    return accepted ? { accepted } : { accepted: false, reason: "already seen (idempotency key)" };
  }

  /**
   * Put an envelope this cell produces on the wire, on behalf of a person.
   *
   * This is not a second way IN — nothing runs, nothing is recorded as a run, no budget is held. It is
   * the outward direction: a window where somebody writes a reply (the escalation inbox) needs to hand
   * the organism a message, and the person is not a cell being invoked. The contact rule decides who
   * receives it, exactly as it does for a run's own emission, and the type must be declared — a window
   * may only send what its cell says it produces.
   */
  send(type: string, payload: Record<string, unknown>, idempotencyKey: string): FanOut {
    if (!this.manifest.produces.includes(type)) {
      throw new Error(`${this.manifest.name} does not produce "${type}" — a window may only send what its cell declares (LAYERS R3)`);
    }
    if (!idempotencyKey.trim()) throw new Error("an envelope needs an idempotency key — without one a double-click is two messages");
    const env = makeEnvelope({
      type,
      payload,
      source: this.manifest.name,
      idempotencyKey,
      outcome: "ok",
      now: () => this.medium.clock.now(),
    });
    return fanOut(this.medium.delivery, this.registry, this.manifest.name, env);
  }

  /**
   * Redraw yourself. The door's way in, for a snapshot, a watch interval or a render route.
   *
   * It is `invoke` with the reserved type, which means it is not a second path either: same queue, same
   * record, same budget, same throttle. A cell that draws a page therefore needs no wire type at all, and
   * six pages stop listening to a tick that meant nothing in particular.
   */
  async render(payload: Record<string, unknown>, idempotencyKey: string): Promise<Receipt> {
    return this.invoke(payload, { type: SELF_TYPE, idempotencyKey });
  }

  /**
   * Enter by parameters. Not a second path: this builds an envelope, offers it, and then works the
   * queue — so with a real bus the call genuinely enqueues and waits, and with no bus the same code
   * runs against an in-memory queue.
   */
  async invoke(payload: Record<string, unknown>, o: { type?: string; idempotencyKey: string; trace?: string } = { idempotencyKey: "" }): Promise<Receipt> {
    const type = o.type ?? this.manifest.consumes[0];
    if (!type) throw new Error(`${this.manifest.name} consumes nothing — say which type you are sending`);
    const env = makeEnvelope({
      type,
      payload,
      source: "invoke",
      idempotencyKey: o.idempotencyKey || `invoke:${type}:${this.medium.clock.now()}`,
      ...(o.trace !== undefined ? { trace: o.trace } : {}),
      now: () => this.medium.clock.now(),
    });
    const offered = this.offer(env);
    if (!offered.accepted) {
      return this.refusal(idemOf(env), offered.reason ?? "refused");
    }
    // This caller's own message, not the oldest one: the answer below goes back to whoever asked, and with a
    // backlog the oldest message is somebody else's work.
    const claimed = this.medium.delivery.claimNext(this.manifest.name, idemOf(env));
    if (!claimed) return this.refusal(idemOf(env), this.medium.delivery.paused?.() ?? "nothing was claimable");
    return this.work(claimed);
  }

  /** Work the queue: claim, run, settle. `max` counts the work done; a message put back for later is not work. */
  async pump(max = 1, o: { onClaim?: () => void } = {}): Promise<Receipt[]> {
    const out: Receipt[] = [];
    let done = 0;
    // What cannot run now is put back and the next one is looked at: it may need no money, or be an old tick
    // that only has to be settled. Put back means out of reach for a minute, so this ends.
    while (done < max && out.length - done < MAX_PUT_BACK) {
      const claimed = this.medium.delivery.claimNext(this.manifest.name);
      if (!claimed) break;
      o.onClaim?.();
      const receipt = await this.work(claimed);
      out.push(receipt);
      if (!receipt.deferred) done++;
    }
    return out;
  }

  /** Run one claimed message, renewing its lease while the work goes on. */
  private async work(claimed: Claimed): Promise<Receipt> {
    const { delivery, clock } = this.medium;
    const startedAt = clock.now();
    // A model call may take three minutes and a lease lasts two: without this a second copy would take the
    // message over and do the same work, paid twice. It stops after MAX_HOLD_MS, so a step that never
    // returns loses its message in the end.
    const renewal = setInterval(() => {
      if (clock.now() - startedAt > MAX_HOLD_MS) return;
      try {
        delivery.renew(claimed.seq, claimed.attempts);
      } catch {
        /* a busy store: the next tick tries again, and the fence decides who owns the message anyway */
      }
    }, delivery.leaseMs / 3);
    renewal.unref();
    try {
      return await this.deliver(JSON.parse(claimed.body) as Envelope, claimed.attempts, claimed);
    } finally {
      clearInterval(renewal);
    }
  }

  private refusal(runId: string, error: string, extra: Partial<Receipt> = {}): Receipt {
    return { runId, status: "refused", steps: [], evidence: [], costUsd: 0, emitted: [], error: hideSecrets(error), ...extra };
  }

  /** The run stopped without an outcome: it waits for money, the model or a service, or the message is another copy's now. */
  private stopped(e: RunStopped, env: Envelope, runId: string, claim?: Claim): Receipt {
    const soFar = e.soFar ?? {};
    if (e instanceof ClaimLost) {
      this.note(runId, "claim", "ok", e.message);
      return this.refusal(runId, e.message, { ...soFar, staleClaim: true });
    }
    if (e instanceof BudgetRefused && !this.shortOfMoney()) {
      this.noteMoney("needs_human", `${e.message} — work waits in the queue until there is money for it`, { needsUsd: e.capUsd });
    }
    return this.postpone(env, runId, e.message, claim, { soFar, ...(e instanceof Unavailable ? { untilMs: e.untilMs } : {}) });
  }

  /** The line that told a person that this cell waits for money, while nothing has said yet that it is over. */
  private shortOfMoney(): StepEvent | undefined {
    const last = this.medium.journal.read({ cell: this.manifest.name, step: MONEY_STEP }).at(-1);
    return last?.status === "needs_human" ? last : undefined;
  }

  private noteMoney(status: "ok" | "needs_human", note: string, more: Record<string, unknown> = {}): void {
    const cell = this.manifest.name;
    this.medium.journal.append({ runId: `money:${cell}:${this.medium.clock.now()}`, cell, step: MONEY_STEP, executor: "code", ms: 0, outputHash: "", status, note, ...more });
  }

  /** Is the sum that was refused still not there? Says so once when it is. */
  private noMoneyYet(): string | undefined {
    const line = this.manifest.budget && this.shortOfMoney();
    if (!line) return undefined;
    const { budget } = this.medium;
    const cap = this.manifest.budget?.max_usd_per_run ?? 0;
    const needs = typeof line.needsUsd === "number" ? Math.min(line.needsUsd, cap) : cap; // the cap may be a lower one by now
    const why = budget.whyNot ? budget.whyNot(needs) : budget.remaining() < needs ? "less than that is left" : undefined;
    if (why !== undefined) return `budget refused ${usd(needs)}: ${why}`;
    this.noteMoney("ok", "there is money again");
    return undefined;
  }

  /**
   * Did this very run already stop for lack of money, or because the model could not be asked, and is that still so?
   * Then its first steps have run, and running them again every minute until somebody pays would repeat their work,
   * and any effect they have, for nothing. A message that has not been tried is let through: it may turn out not to
   * need the model at all.
   */
  private stillWaits(runId: string): { reason: string; untilMs?: number } | undefined {
    const money = this.noMoneyYet();
    const closed = money === undefined && this.manifest.budget ? this.wait?.closed() : undefined;
    if (money === undefined && !closed) return undefined;
    if (!this.medium.journal.read({ cell: this.manifest.name, holds: JSON.stringify(runId) }).some((e) => e.runId === runId)) return undefined;
    return closed ? { reason: closed.message, untilMs: closed.untilMs } : { reason: money! };
  }

  /**
   * Not now: switched off, over the hourly limit, no money, no model, or no service. The message goes back without using an
   * attempt, until `untilMs` when somebody knows a better time than the next minute. It used to be left claimed, so
   * every expired lease counted as an attempt and five of them — ten minutes — buried work that only had to wait
   * (found 2026-12-22).
   *
   * Two exceptions, settled instead of kept: a redraw, because nobody waits for a page that was asked for a
   * minute ago, and a tick whose next one has already come. Without the second, a worker that is switched off
   * collects a tick a minute for ever, and works through all of them on the day it is switched on.
   */
  private postpone(env: Envelope, runId: string, reason: string, claim?: Claim, o: { untilMs?: number; soFar?: Partial<Receipt> } = {}): Receipt {
    const { delivery, clock } = this.medium;
    if (!claim) return this.refusal(runId, reason, o.soFar);
    if (typeOf(env) === SELF_TYPE || isPastTick(env, clock.now())) {
      delivery.complete(claim.seq, claim.attempts);
      return this.refusal(runId, reason, o.soFar);
    }
    delivery.defer(claim.seq, claim.attempts, Math.max(DEFER_MS, (o.untilMs ?? 0) - clock.now()));
    return this.refusal(runId, reason, { ...o.soFar, deferred: true });
  }

  /**
   * What earlier tries of this message have got done, for a worker that would lose something by starting again: a
   * paid answer, or an action outside. The others start from the first step, as cheap as they always were.
   */
  private progressOf(env: Envelope, runId: string, claim?: Claim): Progress | undefined {
    const { progress, clock } = this.medium;
    const type = typeOf(env);
    if (!progress || !claim || type === SELF_TYPE || !this.manifest.steps.some((s) => s.prompt !== undefined || (s.once ?? false) !== false)) return undefined;
    this.madeFrom ??= [folderDigest(this.paths.cellRoot), JSON.stringify(this.config)];
    // the owner may correct the model between two tries, or let code answer, so these are read anew
    const { lines } = readCorrections(this.paths.instanceRoot, this.manifest.name);
    const learned = this.manifest.steps.map((s) => learnedOf(this.paths.instanceRoot, this.manifest.name, s.name)).map((l) => l && [l.use, l.state, l.since]);
    return new Progress(progress, this.manifest.name, idemOf(env), clock, runId, [...this.madeFrom, type, JSON.stringify(lines), JSON.stringify(learned)], payloadOf(env));
  }

  /** Why this cell will not run anything right now, if there is a reason. */
  private notNow(): string | undefined {
    const name = this.manifest.name;
    if (!this.enabled) return `${name} is disabled in this deployment`;
    const perHour = this.manifest.max_runs_per_hour;
    if (perHour !== undefined && hourIsFull(this.medium.journal, name, this.medium.clock.now(), perHour)) {
      return `max_runs_per_hour reached (${perHour}) — anabiosis, not overdraft`;
    }
    return undefined;
  }

  /**
   * The one place a run happens, whichever door the envelope came through.
   *
   * With a `claim`, the order at the end is: confirm the message is still ours, announce, settle. A copy
   * whose lease expired while it worked does not own the message any more, and a result it announces would
   * be a second answer to a question somebody else is already answering — so it says so instead. And a
   * process that dies between announcing and settling runs again and announces the same keys, which the wire
   * drops; settling first would have lost the announcement for good.
   */
  async deliver(env: Envelope, attempt = 0, claim?: Claim): Promise<Receipt> {
    const name = this.manifest.name;
    const type = typeOf(env);
    if (type !== SELF_TYPE && !this.manifest.consumes.includes(type) && !this.opts.allowOrphan) {
      // No later attempt will change this answer, so it goes the way of any failure: retried, then buried.
      if (claim) this.medium.delivery.fail(claim.seq, claim.attempts);
      return this.refusal(idemOf(env), `${name} does not consume ${type}`);
    }
    const reason = this.notNow();
    if (reason) return this.postpone(env, idemOf(env), reason, claim);

    const progress = this.progressOf(env, attempt > 0 ? `${idemOf(env)}:${attempt}` : idemOf(env), claim);
    const runId = progress?.runId ?? (attempt > 0 ? `${idemOf(env)}:${attempt}` : idemOf(env));
    const cause = runOf(env);
    const waits = this.stillWaits(runId);
    if (waits) return this.postpone(env, runId, waits.reason, claim, waits);
    const ctx: StepContext = {
      runId,
      messageKey: idemOf(env),
      spent: 0, // the engine keeps this current as steps run (steps.ts)
      cell: name,
      workflow: this.manifest.workflow,
      type,
      trace: traceOf(env),
      source: sourceOf(env),
      ...(cause !== undefined ? { cause } : {}),
      hurry: () => this.medium.delivery.paused?.() !== undefined || (this.opts.hurry?.() ?? this.medium.delivery.ready().includes(name)),
      input: payloadOf(env),
      state: {},
      trust: trustOf(env),
      config: this.config,
      paths: this.paths,
    };

    const t0 = this.medium.clock.now();
    const { manifest, inUse } = this.asLearned();
    let outcome: RunOutcome;
    try {
      outcome = await runSteps(manifest, this.executors(inUse), ctx, {
        ...this.engineOptions(inUse),
        ...(progress ? { progress } : {}),
        ...(claim ? { stillOurs: () => this.medium.delivery.renew(claim.seq, claim.attempts) } : {}),
      });
    } catch (e) {
      // A refusal is not a failure of the work — it is the brake working.
      if (e instanceof RunStopped) return this.stopped(e, env, runId, claim);
      throw e;
    }

    // What to announce is decided before anything is settled: a step that names an undeclared type is a
    // failed run, and it has to be one while the message can still be retried and seen.
    let requests: EmitRequest[] = [];
    if (outcome.status === "ok") {
      try {
        requests = this.emissions(outcome, ctx.state);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        outcome = { ...outcome, status: "failed", error };
        this.note(runId, "emit", "failed", error.slice(0, 200));
      }
    }

    // the record and the receipt are read by people and pasted into chats
    if (outcome.error !== undefined) outcome = { ...outcome, error: hideSecrets(outcome.error) };

    const trust = this.carriesTrust ? ctx.trust! : worst(ctx.trust!, low(`not-carried:${name}`));
    const ms = this.medium.clock.now() - t0;
    const recordPath = this.record(env, ctx, outcome, trust, ms);

    const stale = claim !== undefined && !this.stillOwns(claim, outcome, type, progress);
    if (stale) this.note(runId, "claim", "ok", `lease expired while working — another copy owns ${claim.seq} now, so this result is not announced`);
    const emitted = stale ? [] : requests.map((r) => this.emit(env, runId, r, outcome, trust));
    if (type !== SELF_TYPE) this.tellRunEnded(env, runId, outcome, ms, stale ? [] : requests);
    if (claim && !stale && (outcome.status !== "failed" || type === SELF_TYPE)) {
      // in this order: forgotten first, a crash in between would send the message round again with nothing remembered
      this.medium.delivery.complete(claim.seq, claim.attempts);
      progress?.forget();
    }

    return {
      runId,
      status: outcome.status,
      steps: outcome.steps,
      evidence: outcome.evidence,
      costUsd: outcome.costUsd,
      ...spendFields(outcome),
      recordPath,
      trust,
      emitted,
      ...(stale ? { staleClaim: true } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  /**
   * A failed run gives the message back here; any other outcome only confirms it is still ours.
   *
   * A failed redraw is not given back: nobody waits for it, and where only the console runs nobody would
   * ever retry it. Five of them filled the queue, and the page then refused to draw for good.
   */
  private stillOwns(claim: Claim, outcome: RunOutcome, type: string, progress?: Progress): boolean {
    const { delivery } = this.medium;
    if (outcome.status !== "failed" || type === SELF_TYPE) return delivery.renew(claim.seq, claim.attempts);
    // before the message goes back, because the next try may begin a moment later
    if (progress && delivery.renew(claim.seq, claim.attempts)) progress.failed(this.manifest.steps.filter((s) => actsOnce(s, type)).map((s) => s.name));
    return delivery.fail(claim.seq, claim.attempts) !== "stale";
  }

  /** One journal line about the run itself rather than about one of its steps. */
  private note(runId: string, step: string, status: "ok" | "failed", note: string): void {
    this.medium.journal.append({ runId, cell: this.manifest.name, step, executor: "code", ms: 0, outputHash: "", status, note });
  }

  /** This worker as it runs here today: some of its steps may have code of this machine beside their model, or before it. */
  private asLearned(): ReturnType<typeof withLearned> {
    const { quarantine } = this.opts;
    return withLearned(this.manifest, {
      instanceRoot: this.paths.instanceRoot,
      config: this.config,
      corrections: whatIsCorrected(this.paths.instanceRoot, this.manifest.name),
      canRun: this.medium.pure !== undefined,
      check: this.policy.codability.check,
      goal: this.goal,
      drifted: (step) => Boolean(quarantine?.has(this.manifest.name, step)),
    });
  }

  private executors(inUse: ReadonlyMap<string, InUse>): Executors {
    const { budget, delivery, clock, journal, tools, pure } = this.medium;
    const { brain } = this;
    const name = this.manifest.name;
    const mcpConfig = join(this.paths.instanceRoot, "out", "config", "mcp", `${name}.json`);
    const ask = brain
      ? makeAiExecutor({
          model: brain.port,
          budget,
          capUsd: this.manifest.budget?.max_usd_per_run ?? 0,
          cellName: name,
          cwd: this.paths.cellRoot,
          ...(this.wait ? { wait: this.wait } : {}),
          corrections: () => readCorrections(this.paths.instanceRoot, name),
          ...(brain.hint ? { modelName: brain.hint } : {}),
          ...(this.manifest.effects.includes("territory.write") ? { territoryRoot: join(this.paths.instanceRoot, "genome") } : {}),
          ...(existsSync(mcpConfig) ? { mcpConfig } : {}),
        })
      : async () => {
          throw new Error(`${name}: this medium has no model, and a step asked for one`);
        };
    const use = tools && makeToolExecutor({ tools, cellName: name, door: (door) => new Wait(journal, clock, CONNECTION_SOURCE, door) });
    const notForAPage = (fn: StepFn, does: string): StepFn => async (step, ctx) => {
      if (ctx.type === SELF_TYPE) throw new NotForAPage(step.name, does);
      return fn(step, ctx);
    };
    const own = makeCodeExecutor(this.paths.cellRoot, this.opts.loadModule);
    return {
      ai: notForAPage(ask, "asks a model"),
      ...(use ? { tool: notForAPage(use, "calls an outside service") } : {}),
      code: (step, ctx) => {
        const code = inUse.get(step.name)?.code;
        return code === undefined ? own(step, ctx) : answerByCode(pure!, code, step, ctx, { wayAt: this.policy.codability.wayAt, at: new Date(clock.now()).toISOString() });
      },
      maintain: makeMaintainExecutor({ delivery, clock, aboutCode: makeCodeKeeper(this.school()) }),
      observe: makeObserveExecutor({
        journal,
        delivery,
        budget,
        registry: this.registry,
        now: () => clock.now(),
        policy: this.policy,
        scheduledTypes: this.scheduledTypes,
        isEnabled: (cell) => this.deploymentRuns(cell),
        ...(this.opts.orgRoot ? { orgRoot: this.opts.orgRoot } : {}),
        instanceRoot: this.paths.instanceRoot,
        recordsRoot: join(this.paths.instanceRoot, "out", "cells"),
        school: this.school(),
      }),
    };
  }

  /** What the steps about learning are told (lesson.ts). */
  private school(): SchoolDeps {
    const { journal, clock, pure, model, models } = this.medium;
    const { quarantine, orgRoot } = this.opts;
    const { instanceRoot } = this.paths;
    const about = (p: ModelPort | undefined): Asked | undefined => p && { ...(p.provider ? { provider: p.provider } : {}), ...(p.own ? { own: true } : {}) };
    const mine = about(this.brain?.port);
    return {
      orgRoot: orgRoot ?? resolve(this.paths.cellRoot, "..", ".."),
      instanceRoot,
      journal,
      policy: this.policy,
      now: () => clock.now(),
      ...(pure ? { pure } : {}),
      ...(quarantine ? { quarantine } : {}),
      ...(mine ? { mine } : {}),
      modelOf: (cell) => about(models?.port(ownersModel(instanceRoot, cell) ?? "") ?? model),
    };
  }

  private engineOptions(inUse: ReadonlyMap<string, InUse>): EngineOptions {
    const { replayPath } = this.opts;
    const confirmAfter = this.opts.confirmAfter ?? this.policy.confirmAfter;
    const { name } = this.manifest;
    const said = (): Corrections => readCorrections(this.paths.instanceRoot, this.manifest.name);
    return {
      journal: this.medium.journal,
      clock: this.medium.clock,
      cases: this.cases,
      receipts: (step, deeds, ctx, spent) => writeReceipts({ instanceRoot: this.paths.instanceRoot, journal: this.medium.journal, now: this.medium.clock.now(), ctx, step, deeds, spent }),
      acceptanceCwd: this.paths.cellRoot,
      ...(this.opts.quarantine !== undefined ? { quarantine: this.opts.quarantine } : {}),
      // the instance's policy, unless this run was explicitly told otherwise (a test, a replay)
      confirmAfter,
      learned: inUse,
      drifted: (step) => {
        const [used, l] = [inUse.get(step), learnedOf(this.paths.instanceRoot, name, step)];
        return used !== undefined && l !== undefined && hasDrifted(this.medium.journal, name, step, { version: used.version, since: l.since, goal: this.goal, confirmAfter });
      },
      agreed: (step) => {
        const [used, l] = [inUse.get(step), learnedOf(this.paths.instanceRoot, name, step)];
        if (!used || !l || l.settled) return;
        if (checksOf(this.medium.journal, name, step, { version: used.version, since: l.since, goal: this.goal }).of >= this.goal.sample) settle(this.paths.instanceRoot, name, step, l);
      },
      ...(replayPath !== undefined ? { replayPath, signature: (step, ctx) => signatureOf(step, ctx, said()) } : {}),
    };
  }

  private record(env: Envelope, ctx: StepContext, outcome: RunOutcome, trust: TrustLabel, durationMs: number): string {
    return writeRunRecord(
      this.paths.cellRuns,
      {
        cell: ctx.cell,
        task: String(ctx.input.task ?? idemOf(env)),
        workflow: ctx.workflow,
        outcome: outcome.status,
        ...spendFields(outcome),
        corrections: [...new Set(outcome.steps.flatMap((s) => s.corrections ?? []))],
        durationMs,
        body: [
          `# ${ctx.cell} · ${ctx.type}`,
          "",
          `steps: ${outcome.steps.map((s) => `${s.name}(${s.executor}/${s.status})`).join(" → ")}`,
          `trust: ${trust.level}${trust.reasons.length ? ` (${trust.reasons.join(", ")})` : ""}`,
          ...(outcome.evidence.length ? ["", "evidence:", ...outcome.evidence.map((e) => `- ${e}`)] : []),
          ...(outcome.error ? ["", `error: ${outcome.error}`] : []),
        ].join("\n"),
      },
      ctx.runId,
      this.medium.clock.now(),
    );
  }

  /**
   * What the cell produced, as declared. One produced type takes the last step's output; a cell that
   * produces several requires the step to say which by returning `emit`. Emitting an undeclared type
   * throws — a wire nobody could have drawn from the manifests is not a wire, it is a surprise.
   */
  private emissions(outcome: RunOutcome, state: Record<string, unknown>): EmitRequest[] {
    const produces = this.manifest.produces;
    if (!produces.length) return [];
    // A cell's conclusion is its LAST step. If that step did not run — its declared precondition did not
    // hold — the cell has no conclusion, and silence is the honest emission.
    //
    // The first attempt here took "the last step that actually ran", which quietly published an
    // intermediate step's output under the cell's produced type: a confident envelope carrying the wrong
    // shape. Emitting nothing is the only answer that cannot lie.
    const last = outcome.steps[outcome.steps.length - 1];
    if (!last || last.status === "skipped") return [];
    const lastOutput = state[last.name];
    const requests: EmitRequest[] = [];

    // An `emit` key in the last step's output is a DECISION, and that includes an empty list. Checking
    // truthiness instead cost a real bug: telegram-gateway sending a chat reply had nothing to announce,
    // returned no emission, and layer 2 helpfully published its send-receipt as an INBOUND chat message —
    // the cell's single produced type, applied by default. "Nothing to send" has to be sayable.
    const declaredEmit = (o: unknown): EmitRequest[] | undefined => {
      if (!o || typeof o !== "object" || !("emit" in o)) return undefined;
      const e = (o as { emit?: EmitRequest | EmitRequest[] }).emit;
      if (e === undefined || e === null) return [];
      return Array.isArray(e) ? e : [e];
    };
    const explicit = declaredEmit(lastOutput);
    if (explicit) requests.push(...explicit);
    else if (produces.length === 1) {
      requests.push({ type: produces[0]!, payload: (lastOutput && typeof lastOutput === "object" ? (lastOutput as Record<string, unknown>) : { output: lastOutput }) });
    }

    for (const req of requests) {
      if (!produces.includes(req.type)) {
        throw new Error(`${this.manifest.name}: step emitted "${req.type}", which is not in produces[] — declare it or do not send it`);
      }
      if (req.after_ms !== undefined && !(Number.isFinite(req.after_ms) && req.after_ms >= 0)) {
        throw new Error(`${this.manifest.name}: "${req.type}" should wait ${JSON.stringify(req.after_ms)}, and after_ms is a number of milliseconds`);
      }
      // it would be lost without a word: step-switch had told itself to switch in this way, and never did (2026-12-23)
      const hears = this.registry.consumersOf(req.type).map((c) => c.name);
      if (!req.after_ms && hears.length === 1 && hears[0] === this.manifest.name) throw new Error(`${this.manifest.name} sends "${req.type}" to nobody but itself, and that arrives only with after_ms`);
    }
    return requests;
  }

  private tellRunEnded(env: Envelope, runId: string, outcome: RunOutcome, ms: number, sent: EmitRequest[]): void {
    const cause = runOf(env);
    writeRunLine(this.medium.journal, {
      cell: this.manifest.name,
      runId,
      type: typeOf(env),
      outcome: outcome.status,
      ms,
      spend: spendFields(outcome),
      trace: traceOf(env),
      source: sourceOf(env),
      ...(cause !== undefined ? { cause } : {}),
      emitted: sent.map((r) => r.type),
      ...(outcome.error !== undefined ? { error: outcome.error.slice(0, 200) } : {}),
    });
  }

  private emit(cause: Envelope, runId: string, req: EmitRequest, outcome: RunOutcome, trust: TrustLabel): FanOut {
    const env = makeEnvelope({
      type: req.type,
      payload: req.payload ?? {},
      source: this.manifest.name,
      // derived from the cause, so a re-run of the same work does not double-apply downstream —
      // unless the step named the domain's own identity for it (see EmitRequest.idempotency_key)
      idempotencyKey: req.idempotency_key?.trim() || `${idemOf(cause)}→${req.type}`,
      trace: this.partOf(req.trace) ?? traceOf(cause),
      run: runId,
      trust,
      outcome: "ok",
      evidence: req.evidence ?? outcome.evidence.map((ref) => ({ kind: "file", ref })),
      now: () => this.medium.clock.now(),
    });
    return fanOut(this.medium.delivery, this.registry, this.manifest.name, env, req.after_ms ? { afterMs: Math.max(MIN_NOTE_MS, req.after_ms) } : {});
  }

  /** The story a step wants to go on with, if this worker has had a part in it. */
  private partOf(trace: string | undefined): string | undefined {
    return trace !== undefined && runLines(this.medium.journal, { cell: this.manifest.name, holds: JSON.stringify(trace) }).some((r) => r.trace === trace) ? trace : undefined;
  }
}
