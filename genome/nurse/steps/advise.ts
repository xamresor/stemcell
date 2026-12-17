// The ONE advisory table — v1 had two hand-copied ~30-line blocks whose latch asymmetry hid
// two episode bugs (2026-07-11 review). Here the episode LAW is a single loop no check escapes:
//   value === undefined  → UNKNOWN: the latch is untouched (a failed measurement is not a verdict)
//   condition holds      → command once per episode (latch arms)
//   condition cleared    → latch drops; a future episode may command again
export interface CheckResult {
  /** latch key inside CellRecord.commands (e.g. "differentiation", "mimicry:draft") */
  latchKey: string;
  envType: string;
  /** the measured value; undefined = the measurement itself failed/insufficient */
  value: number | undefined;
  condition: (value: number) => boolean;
  payload: Record<string, unknown>;
  detail: string;
}

export interface Advisory {
  latchKey: string;
  envType: string;
  payload: Record<string, unknown>;
  detail: string;
}

export function advise(commands: Record<string, boolean>, checks: CheckResult[]): Advisory[] {
  const out: Advisory[] = [];
  for (const c of checks) {
    if (c.value === undefined) continue; // unknown ≠ cleared — the law
    if (c.condition(c.value)) {
      if (!commands[c.latchKey]) {
        commands[c.latchKey] = true;
        out.push({ latchKey: c.latchKey, envType: c.envType, payload: c.payload, detail: c.detail });
      }
    } else {
      commands[c.latchKey] = false; // the condition itself cleared — episode over
    }
  }
  return out;
}
