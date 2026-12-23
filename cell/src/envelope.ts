// The one message shape — and in v3 it IS an A2A Task rather than something we project into one.
//
// v2 kept a private envelope and converted at the boundary. That works until the conversion is the
// only place two ideas meet, and then every argument about "what is really in a message" has two
// answers. Here there is one: an envelope is an A2A Task (spec v1.0) whose metadata carries the
// four things A2A has no slot for — the routing type, the payload, who sent it, and the
// idempotency key — under a namespace that cannot collide with theirs.
//
// Two lines that are easy to lose and expensive to lose:
//
//   · their version is not our version. Every envelope pins `stemcell.contract_version`, so a row
//     written today still reads after A2A publishes a breaking change. It costs one integer.
//   · we take the SHAPE, not the addressing. A2A tasks are sent to an agent you have chosen. Ours
//     are not sent to anyone: delivery is produces[] ∩ consumes[] over the type. The day a sender
//     names a recipient, the organism stops assembling itself (docs/LAYERS.md R3).
//
// Nothing outside this module writes a "stemcell.*" key by hand. That is the point of the accessors.
import { randomUUID } from "node:crypto";
import { readTrust, type TrustLabel } from "./trust.js";
import { Ajv2020 } from "ajv/dist/2020.js";
// IMPORTED, not read from disk: the schema must travel inside whatever artifact carries this code —
// a single-file binary has no ../contracts to read. (v2 learned this from the compile experiment.)
import schemaJson from "../../contracts/envelope.schema.json" with { type: "json" };

/** The contract version this build writes. Bump when the envelope's own meaning changes. */
export const CONTRACT_VERSION = 1;

/** Pinned A2A revision. If they rename a field, fix this module — never the storage. */
export const A2A_SPEC_VERSION = "1.0";

const NS = "stemcell" as const;
const K = {
  contractVersion: `${NS}.contract_version`,
  type: `${NS}.type`,
  payload: `${NS}.payload`,
  source: `${NS}.source`,
  idem: `${NS}.idempotency_key`,
  result: `${NS}.result`,
  trust: `${NS}.trust`,
  evidenceKind: `${NS}.evidence_kind`,
  run: `${NS}.run`,
} as const;

export type TaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_AUTH_REQUIRED";

/**
 * Our three outcomes. `needs_human` and INPUT_REQUIRED are not an approximation of each other —
 * they are the same idea, which is the strongest single argument for adopting the shape.
 */
export type Outcome = "ok" | "failed" | "needs_human";

const STATE_OF: Record<Outcome, TaskState> = {
  ok: "TASK_STATE_COMPLETED",
  failed: "TASK_STATE_FAILED",
  needs_human: "TASK_STATE_INPUT_REQUIRED",
};
const OUTCOME_OF: Partial<Record<TaskState, Outcome>> = {
  TASK_STATE_COMPLETED: "ok",
  TASK_STATE_FAILED: "failed",
  TASK_STATE_INPUT_REQUIRED: "needs_human",
};

export interface Part {
  text?: string;
  url?: string;
  data?: unknown;
  filename?: string;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
}

export interface Envelope {
  id: string;
  contextId: string;
  status: { state: TaskState; timestamp?: string };
  artifacts?: Artifact[];
  metadata: Record<string, unknown>;
}

/** A reference to something that either exists or does not — which is what makes an outcome decidable. */
export interface Evidence {
  kind: string;
  ref: string;
  label?: string;
}

// ── validation ────────────────────────────────────────────────────────────────

// validateFormats:false — "date-time" in the schema is documentation, not a runtime check.
const ajv = new Ajv2020({ allErrors: true, validateFormats: false });
// $id dropped rather than overwritten with undefined: ajv resolves $id against a real registry, and
// under exactOptionalPropertyTypes an explicit undefined is a different thing from an absent key.
const { $id: _unusedSchemaId, ...envelopeSchema } = schemaJson as Record<string, unknown>;
void _unusedSchemaId;
const validate = ajv.compile(envelopeSchema);

export function validateEnvelope(candidate: unknown): string[] {
  if (validate(candidate)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`);
}

// ── accessors — the only code that knows the metadata keys ─────────────────────

export const typeOf = (e: Envelope): string => String(e.metadata[K.type]);
export const payloadOf = (e: Envelope): Record<string, unknown> => (e.metadata[K.payload] ?? {}) as Record<string, unknown>;
export const sourceOf = (e: Envelope): string => String(e.metadata[K.source]);
export const idemOf = (e: Envelope): string => String(e.metadata[K.idem]);
export const traceOf = (e: Envelope): string => e.contextId;
/** the run that sent it, when a worker did: whoever tells the story of a message needs it, and nothing else does */
export const runOf = (e: Envelope): string | undefined => e.metadata[K.run] as string | undefined;
export const contractVersionOf = (e: Envelope): number => Number(e.metadata[K.contractVersion] ?? 1);
export const resultOf = (e: Envelope): Record<string, unknown> | undefined =>
  e.metadata[K.result] as Record<string, unknown> | undefined;

/** How far the content can be relied on. A message without a label is low (cell/src/trust.ts). */
export const trustOf = (e: Envelope): TrustLabel => readTrust(e.metadata[K.trust]);

/** undefined while the task is still in flight — SUBMITTED and WORKING are not outcomes. */
export const outcomeOf = (e: Envelope): Outcome | undefined => OUTCOME_OF[e.status.state];

export function evidenceOf(e: Envelope): Evidence[] {
  return (e.artifacts ?? [])
    .filter((a) => a.artifactId.startsWith(`${e.id}/evidence/`))
    .map((a) => {
      const part = a.parts[0];
      const ev: Evidence = { kind: String(part?.metadata?.[K.evidenceKind] ?? "artifact"), ref: part?.url ?? "" };
      if (a.name !== undefined) ev.label = a.name;
      return ev;
    });
}

// ── construction ──────────────────────────────────────────────────────────────

export interface MakeEnvelope {
  type: string;
  payload: Record<string, unknown>;
  source: string;
  idempotencyKey: string;
  /** the cause this envelope descends from; a new trace is started when omitted */
  trace?: string;
  /** the run that sends it */
  run?: string;
  outcome?: Outcome;
  result?: Record<string, unknown>;
  evidence?: Evidence[];
  /** absent = the message carries no label, and every reader takes it as low */
  trust?: TrustLabel;
  /** injected so a test is deterministic and a retry is not "now" (docs/LAYERS.md, medium: clock) */
  now?: () => number;
}

export function makeEnvelope(input: MakeEnvelope): Envelope {
  const id = randomUUID();
  const ts = new Date(input.now?.() ?? Date.now()).toISOString();
  const metadata: Record<string, unknown> = {
    [K.contractVersion]: CONTRACT_VERSION,
    [K.type]: input.type,
    [K.payload]: input.payload,
    [K.source]: input.source,
    [K.idem]: input.idempotencyKey,
  };
  if (input.result !== undefined) metadata[K.result] = input.result;
  if (input.trust !== undefined) metadata[K.trust] = input.trust;
  if (input.run !== undefined) metadata[K.run] = input.run;

  const artifacts: Artifact[] = (input.evidence ?? []).map((e, i) => ({
    artifactId: `${id}/evidence/${i}`,
    ...(e.label !== undefined ? { name: e.label } : {}),
    parts: [{ url: e.ref, metadata: { [K.evidenceKind]: e.kind } }],
  }));

  const env: Envelope = {
    id,
    contextId: input.trace ?? randomUUID(),
    status: { state: input.outcome ? STATE_OF[input.outcome] : "TASK_STATE_SUBMITTED", timestamp: ts },
    metadata,
  };
  if (artifacts.length) env.artifacts = artifacts;
  return env;
}

/** Settle an in-flight envelope. Returns a new one — an envelope already written is never edited. */
export function settle(e: Envelope, outcome: Outcome, extra: { result?: Record<string, unknown>; evidence?: Evidence[]; now?: () => number } = {}): Envelope {
  const metadata = { ...e.metadata };
  if (extra.result !== undefined) metadata[K.result] = extra.result;
  const artifacts = [
    ...(e.artifacts ?? []),
    ...(extra.evidence ?? []).map((ev, i) => ({
      artifactId: `${e.id}/evidence/${(e.artifacts?.length ?? 0) + i}`,
      ...(ev.label !== undefined ? { name: ev.label } : {}),
      parts: [{ url: ev.ref, metadata: { [K.evidenceKind]: ev.kind } }],
    })),
  ];
  const out: Envelope = {
    id: e.id,
    contextId: e.contextId,
    status: { state: STATE_OF[outcome], timestamp: new Date(extra.now?.() ?? Date.now()).toISOString() },
    metadata,
  };
  if (artifacts.length) out.artifacts = artifacts;
  return out;
}

/**
 * A task from a stranger. It is NOT coerced into an envelope: a foreign task has no routing type,
 * no idempotency key and no source we trust, and inventing them is how untrusted input becomes a
 * first-class message. Foreign traffic enters through a gateway cell that builds a proper envelope
 * and treats everything it read as data (invariant 10).
 */
export function isOurs(task: { metadata?: Record<string, unknown> }): boolean {
  return typeof task.metadata?.[K.type] === "string" && typeof task.metadata?.[K.idem] === "string";
}
