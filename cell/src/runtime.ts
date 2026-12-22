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
import { loadManifest, type CellManifest, type MediumPort } from "./manifest.js";
import type { Medium } from "@stem-cell/medium";
import { loadLayeredConfig, loadDeploymentGrants, loadPolicy, loadTrustCarry, configLayers, type ConfigLayers, type Policy } from "./config.js";
import { makeAiExecutor, makeCodeExecutor, makeMaintainExecutor, BudgetRefused, type ModuleLoader } from "./executors.js";
import { runSteps, type RunOutcome, type StepContext, type StepOutcome } from "./steps.js";
import { writeRunRecord } from "./records.js";
import { fanOut, type FanOut } from "./routing.js";
import { StaticRegistry, type AnyRegistry } from "./registry.js";
import { low, worst, type TrustLabel } from "./trust.js";
import { makeEnvelope, payloadOf, idemOf, traceOf, trustOf, typeOf, type Envelope, type Evidence } from "./envelope.js";
import { runsInLastHour } from "./projections.js";
import { makeObserveExecutor } from "./observe.js";
import type { Quarantine } from "./canary.js";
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

export interface Receipt {
  runId: string;
  /** `refused` is not a failure: the cell was asked for something it will not do right now */
  status: "ok" | "failed" | "needs_human" | "refused";
  steps: StepOutcome[];
  evidence: string[];
  costUsd: number;
  recordPath?: string;
  emitted: FanOut[];
  /** the label this run ended with, which is what its messages carry */
  trust?: TrustLabel;
  /** the lease expired while this ran: another copy owns the message, so nothing was announced */
  staleClaim?: boolean;
  error?: string;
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
}

export class Cell {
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
    /** what this instance announces on a timer — see OrganismView.scheduled */
    readonly scheduledTypes: string[],
    /** may what this cell emits keep the label of its run? The manifest asks, the deployment answers */
    private readonly carriesTrust: boolean,
  ) {}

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
        throw new Error(
          `${manifest.name}: this deployment does not grant ${missing.join(", ")} — ` +
            `the cell declares the effects it needs and the deployment allowlist decides (invariant 10)`,
        );
      }

      // a cell may only reach for what it declared, and only for what this medium actually has
      const available = new Set<MediumPort>(["delivery", "journal", "budget", "clock", ...(o.medium.model ? (["model"] as const) : [])]);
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
      o.medium,
      registry,
      { ...o, orgRoot, instanceRoot, cellRoot },
      loadPolicy(orgRoot, instanceRoot),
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
      return {
        runId: idemOf(env),
        status: "refused",
        steps: [],
        evidence: [],
        costUsd: 0,
        emitted: [],
        ...(offered.reason !== undefined ? { error: offered.reason } : {}),
      };
    }
    const done = await this.pump(1);
    return (
      done[0] ?? { runId: idemOf(env), status: "refused", steps: [], evidence: [], costUsd: 0, emitted: [], error: "nothing was claimable" }
    );
  }

  /** Work the queue: claim, run, settle. Returns a receipt per message actually handled. */
  async pump(max = 1): Promise<Receipt[]> {
    const out: Receipt[] = [];
    for (let i = 0; i < max; i++) {
      const claimed = this.medium.delivery.claimNext(this.manifest.name);
      if (!claimed) break;
      const env = JSON.parse(claimed.body) as Envelope;
      out.push(await this.deliver(env, claimed.attempts, claimed));
    }
    return out;
  }

  /**
   * The one place a run happens, whichever door the envelope came through.
   *
   * When a `claim` is given, settling happens HERE and BEFORE the emission — because a copy whose lease
   * expired while it worked does not own this message any more, and a result it announces would be a second
   * answer to a question somebody else is already answering. It says so instead.
   */
  async deliver(env: Envelope, attempt = 0, claim?: { seq: number; attempts: number }): Promise<Receipt> {
    const name = this.manifest.name;
    const type = typeOf(env);
    if (type !== SELF_TYPE && !this.manifest.consumes.includes(type) && !this.opts.allowOrphan) {
      return { runId: idemOf(env), status: "refused", steps: [], evidence: [], costUsd: 0, emitted: [], error: `${name} does not consume ${type}` };
    }
    if (!this.enabled) {
      return { runId: idemOf(env), status: "refused", steps: [], evidence: [], costUsd: 0, emitted: [], error: `${name} is disabled in this deployment` };
    }
    const perHour = this.manifest.max_runs_per_hour;
    if (perHour !== undefined && runsInLastHour(this.medium.journal, name, this.medium.clock.now()) >= perHour) {
      return {
        runId: idemOf(env),
        status: "refused",
        steps: [],
        evidence: [],
        costUsd: 0,
        emitted: [],
        error: `max_runs_per_hour reached (${perHour}) — anabiosis, not overdraft`,
      };
    }

    const runId = attempt > 0 ? `${idemOf(env)}:${attempt}` : idemOf(env);
    const ctx: StepContext = {
      runId,
      spent: 0, // the engine keeps this current as steps run (steps.ts)
      cell: name,
      workflow: this.manifest.workflow,
      type,
      input: payloadOf(env),
      state: {},
      trust: trustOf(env),
      config: this.config,
      paths: this.paths,
    };

    const capUsd = this.manifest.budget?.max_usd_per_run ?? 0;
    const model = this.medium.model;
    const t0 = this.medium.clock.now();
    let outcome: RunOutcome;
    try {
      outcome = await runSteps(
        this.manifest,
        {
          ai: model
            ? makeAiExecutor({
                model,
                budget: this.medium.budget,
                capUsd,
                cellName: name,
                cwd: this.paths.cellRoot,
                ...(typeof this.config.model === "string" ? { modelName: this.config.model } : {}),
                ...(this.manifest.effects.includes("territory.write") ? { territoryRoot: join(this.paths.instanceRoot, "genome") } : {}),
                ...(existsSync(join(this.paths.instanceRoot, "out", "config", "mcp", `${name}.json`))
                  ? { mcpConfig: join(this.paths.instanceRoot, "out", "config", "mcp", `${name}.json`) }
                  : {}),
              })
            : async () => {
                throw new Error(`${name}: this medium has no model, and a step asked for one`);
              },
          code: makeCodeExecutor(this.paths.cellRoot, this.opts.loadModule),
          maintain: makeMaintainExecutor({ delivery: this.medium.delivery, clock: this.medium.clock }),
          observe: makeObserveExecutor({
            journal: this.medium.journal,
            delivery: this.medium.delivery,
            budget: this.medium.budget,
            registry: this.registry,
            now: () => this.medium.clock.now(),
            policy: this.policy,
            scheduledTypes: this.scheduledTypes,
            isEnabled: (name) => this.deploymentRuns(name),
            ...(this.opts.orgRoot ? { orgRoot: this.opts.orgRoot } : {}),
            instanceRoot: this.paths.instanceRoot,
            recordsRoot: join(this.paths.instanceRoot, "out", "cells"),
          }),
        },
        ctx,
        {
          journal: this.medium.journal,
          clock: this.medium.clock,
          acceptanceCwd: this.paths.cellRoot,
          ...(this.opts.quarantine !== undefined ? { quarantine: this.opts.quarantine } : {}),
          // the instance's policy, unless this run was explicitly told otherwise (a test, a replay)
          confirmAfter: this.opts.confirmAfter ?? this.policy.confirmAfter,
          ...(this.opts.replayPath !== undefined ? { replayPath: this.opts.replayPath } : {}),
        },
      );
    } catch (e) {
      // A budget refusal is not a failure of the work — it is the brake working. It must not consume
      // an attempt, so the message goes back for later rather than towards the dead letters.
      if (e instanceof BudgetRefused) {
        return { runId, status: "refused", steps: [], evidence: [], costUsd: 0, emitted: [], error: e.message };
      }
      throw e;
    }

    const trust = this.carriesTrust ? ctx.trust! : worst(ctx.trust!, low(`not-carried:${name}`));
    const recordPath = writeRunRecord(
      this.paths.cellRuns,
      {
        cell: name,
        task: String(ctx.input.task ?? idemOf(env)),
        workflow: this.manifest.workflow,
        outcome: outcome.status,
        costUsd: outcome.costUsd,
        durationMs: this.medium.clock.now() - t0,
        body: [
          `# ${name} · ${type}`,
          "",
          `steps: ${outcome.steps.map((s) => `${s.name}(${s.executor}/${s.status})`).join(" → ")}`,
          `trust: ${trust.level}${trust.reasons.length ? ` (${trust.reasons.join(", ")})` : ""}`,
          ...(outcome.evidence.length ? ["", "evidence:", ...outcome.evidence.map((e) => `- ${e}`)] : []),
          ...(outcome.error ? ["", `error: ${outcome.error}`] : []),
        ].join("\n"),
      },
      runId,
      this.medium.clock.now(),
    );

    // Settle first when we are working a claim. A stale claim means another copy reclaimed this message
    // while we were slow, and it — not us — will answer for it.
    let stale = false;
    if (claim) {
      if (outcome.status === "failed") {
        const verdict = this.medium.delivery.fail(claim.seq, claim.attempts);
        stale = verdict === "stale";
      } else {
        // refused settles as done too: it is not this message's fault, and retrying it forever is worse
        stale = !this.medium.delivery.complete(claim.seq, claim.attempts);
      }
      if (stale) {
        this.medium.journal.append({
          runId,
          cell: name,
          step: "claim",
          executor: "code",
          ms: 0,
          outputHash: "",
          status: "ok",
          note: `lease expired while working — another copy owns ${claim.seq} now, so this result is not announced`,
        });
      }
    }

    const emitted = outcome.status === "ok" && !stale ? this.emit(env, outcome, ctx.state, trust) : [];
    return {
      runId,
      status: outcome.status,
      steps: outcome.steps,
      evidence: outcome.evidence,
      costUsd: outcome.costUsd,
      recordPath,
      trust,
      emitted,
      ...(stale ? { staleClaim: true } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  /**
   * What the cell produced, as declared. One produced type takes the last step's output; a cell that
   * produces several requires the step to say which by returning `emit`. Emitting an undeclared type
   * throws — a wire nobody could have drawn from the manifests is not a wire, it is a surprise.
   */
  private emit(cause: Envelope, outcome: RunOutcome, state: Record<string, unknown>, trust: TrustLabel): FanOut[] {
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

    const out: FanOut[] = [];
    for (const req of requests) {
      if (!produces.includes(req.type)) {
        throw new Error(`${this.manifest.name}: step emitted "${req.type}", which is not in produces[] — declare it or do not send it`);
      }
      const env = makeEnvelope({
        type: req.type,
        payload: req.payload ?? {},
        source: this.manifest.name,
        // derived from the cause, so a re-run of the same work does not double-apply downstream —
        // unless the step named the domain's own identity for it (see EmitRequest.idempotency_key)
        idempotencyKey: req.idempotency_key?.trim() || `${idemOf(cause)}→${req.type}`,
        trace: traceOf(cause),
        trust,
        outcome: "ok",
        evidence: req.evidence ?? outcome.evidence.map((ref) => ({ kind: "file", ref })),
        now: () => this.medium.clock.now(),
      });
      out.push(fanOut(this.medium.delivery, this.registry, this.manifest.name, env));
    }
    return out;
  }
}
