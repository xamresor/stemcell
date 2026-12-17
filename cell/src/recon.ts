// Shape, not content — and the filter that makes it true rather than promised.
//
// `docs/LAYERS.md` R7 says the forge reads SHAPE: schemas, field names, types, counts, response shapes —
// never rows, mail bodies or names. It also says a filter sits between recon and the model, and that a test
// proves it ran. Until this file existed, R7 was prose, and prose is exactly what the whole re-cut is a
// reaction to: a rule only a human can check is a rule that drifts.
//
// The mechanism is deliberately blunt. A cell cannot be trusted to redact itself — a step that "is careful"
// is a step one refactor away from not being careful — so the redaction happens in LAYER 2, at the one
// boundary that matters: the moment a prompt is built. An ai step declares `shape_only = true`, and every
// piece of state interpolated into its prompt is replaced by its shape before the model can see it.
//
// What survives:
//   · the structure — objects, arrays, how deep, how many
//   · field names, because "there is a column called email" is how you plan work
//   · types and lengths, because "a string of about 40 characters" is shape
//   · numbers?  NO. A number is a value, and "12" can be a salary as easily as a row count.
//
// What a person may deliberately let through is an allowlist of exact strings — R7's "real values, when
// genuinely needed, are a human-approved list". Anything not on it is dropped and COUNTED, so the run
// record can say `valuesDropped: 431` and a test can assert the filter was not simply skipped.

/** A value, described rather than shown. */
export type Shape =
  | { kind: "object"; fields: Record<string, Shape> }
  | { kind: "array"; length: number; of?: Shape }
  | { kind: "string"; length: number }
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "null" }
  | { kind: "kept"; value: string };

export interface ShapeOptions {
  /** exact strings a person approved for this cell. Everything else is described, never shown. */
  approved?: readonly string[];
  /** how deep to describe before saying "deeper than this" — a runaway structure is not shape either */
  maxDepth?: number;
}

export interface ShapeResult {
  shape: Shape;
  /** how many values were replaced by a description. The number a test asserts on. */
  dropped: number;
  /** how many exact values came through because a person approved them */
  kept: number;
}

const MAX_DEPTH = 8;

/**
 * Describe a value without showing it.
 *
 * Arrays are described by their length and the shape of their FIRST element, because a thousand rows have
 * one shape and describing each of them is just the data again with extra steps.
 */
export function shapeOf(value: unknown, opts: ShapeOptions = {}, depth = 0): ShapeResult {
  const approved = new Set(opts.approved ?? []);
  const limit = opts.maxDepth ?? MAX_DEPTH;

  if (depth > limit) return { shape: { kind: "string", length: 0 }, dropped: 1, kept: 0 };
  if (value === null || value === undefined) return { shape: { kind: "null" }, dropped: 0, kept: 0 };
  if (typeof value === "boolean") return { shape: { kind: "boolean" }, dropped: 0, kept: 0 };
  if (typeof value === "number") {
    // A number is a value. "12" is a row count or a salary, and the filter cannot tell which.
    return { shape: { kind: "number" }, dropped: 1, kept: 0 };
  }
  if (typeof value === "string") {
    if (approved.has(value)) return { shape: { kind: "kept", value }, dropped: 0, kept: 1 };
    return { shape: { kind: "string", length: value.length }, dropped: 1, kept: 0 };
  }
  if (Array.isArray(value)) {
    if (!value.length) return { shape: { kind: "array", length: 0 }, dropped: 0, kept: 0 };
    const first = shapeOf(value[0], opts, depth + 1);
    // every element after the first is dropped whole: its shape is the first one's, and its content is not
    // ours to look at
    return { shape: { kind: "array", length: value.length, of: first.shape }, dropped: first.dropped, kept: first.kept };
  }
  if (typeof value === "object") {
    const fields: Record<string, Shape> = {};
    let dropped = 0;
    let kept = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const inner = shapeOf(v, opts, depth + 1);
      fields[k] = inner.shape; // the NAME survives: "there is a column called email" is how you plan work
      dropped += inner.dropped;
      kept += inner.kept;
    }
    return { shape: { kind: "object", fields }, dropped, kept };
  }
  return { shape: { kind: "string", length: 0 }, dropped: 1, kept: 0 };
}

/** The shape as something a prompt can carry: readable, and unmistakably not the data. */
export function renderShape(shape: Shape, indent = 0): string {
  const pad = "  ".repeat(indent);
  switch (shape.kind) {
    case "object": {
      const entries = Object.entries(shape.fields);
      if (!entries.length) return "{}";
      return `{\n${entries.map(([k, v]) => `${pad}  ${k}: ${renderShape(v, indent + 1)}`).join("\n")}\n${pad}}`;
    }
    case "array":
      return shape.length === 0 ? "[] (empty)" : `[${shape.length} × ${renderShape(shape.of!, indent)}]`;
    case "string":
      return `<string, ${shape.length} chars>`;
    case "number":
      return "<number>";
    case "boolean":
      return "<boolean>";
    case "null":
      return "<absent>";
    case "kept":
      return JSON.stringify(shape.value);
  }
}

export interface RedactedState {
  /** state with every value replaced by its shape, ready to be interpolated into a prompt */
  state: Record<string, unknown>;
  dropped: number;
  kept: number;
}

/**
 * The boundary itself: a step's state, described.
 *
 * Called by the ai executor when a step declares `shape_only`, so nothing between recon and the model has
 * to remember to be careful. The counts come back with it, because "the filter ran" is a claim that should
 * be checkable from the run record rather than believed.
 */
export function redactState(state: Record<string, unknown>, opts: ShapeOptions = {}): RedactedState {
  const out: Record<string, unknown> = {};
  let dropped = 0;
  let kept = 0;
  for (const [step, value] of Object.entries(state)) {
    const r = shapeOf(value, opts);
    out[step] = renderShape(r.shape);
    dropped += r.dropped;
    kept += r.kept;
  }
  return { state: out, dropped, kept };
}
