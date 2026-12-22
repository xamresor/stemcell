// The trust label: how far the content of a message can be relied on. It only ever goes down.
//
// The levels are those of Aegis (HIGH, LOW, QUARANTINED), so a gateway can read the label without a table.
// No label, or one that does not parse, is `low`.
//
// The label stops poisoned TEXT from being taken for a checked fact. It is not signed: a process that can write
// to the queue's file can write any label. What guards an irreversible act is the gateway at the exit.
export const TRUST_LEVELS = ["high", "low", "quarantined"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];
export interface TrustLabel {
  level: TrustLevel;
  /** why it is not high: short codes, oldest first */
  reasons: string[];
}

const MAX_REASONS = 8;

export const HIGH: TrustLabel = { level: "high", reasons: [] };
export const low = (reason: string): TrustLabel => ({ level: "low", reasons: [reason] });

/** Read a label somebody else wrote. Anything unclear is low. */
export function readTrust(raw: unknown): TrustLabel {
  if (raw === undefined || raw === null) return low("unlabelled");
  const r = raw as { level?: unknown; reasons?: unknown };
  const reasons = typeof raw === "object" && r.reasons === undefined ? [] : r.reasons;
  const sound =
    typeof raw === "object" && Object.keys(raw).every((k) => k === "level" || k === "reasons") &&
    TRUST_LEVELS.includes(r.level as TrustLevel) && Array.isArray(reasons) && reasons.every((x) => typeof x === "string");
  if (!sound) return low("malformed-label");
  return { level: r.level as TrustLevel, reasons: (reasons as string[]).map((x) => x.slice(0, 120)).slice(0, MAX_REASONS) };
}

/** The worse of two labels, with the reasons of both. There is no function that raises one. */
export function worst(a: TrustLabel, b: TrustLabel): TrustLabel {
  const level = TRUST_LEVELS[Math.max(TRUST_LEVELS.indexOf(a.level), TRUST_LEVELS.indexOf(b.level))]!;
  return { level, reasons: [...new Set([...a.reasons, ...b.reasons])].slice(0, MAX_REASONS) };
}
