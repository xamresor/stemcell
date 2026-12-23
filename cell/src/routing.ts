// Fan-out over the delivery port, driven by the registry and by nothing else.
//
// This is the only file allowed to decide who receives an envelope, and the decision has exactly one
// input: which cells declare the type in consumes[]. No sender names a recipient, nothing consults a
// diagram, and the delivery port is never asked for an opinion — it is a wire.
import type { DeliveryPort } from "@stem-cell/medium";
import { idemOf, typeOf, type Envelope } from "./envelope.js";
import type { AnyRegistry } from "./registry.js";

export interface FanOut {
  /** every registered consumer of this type, the producer excluded */
  consumers: string[];
  /** consumers the envelope was newly enqueued for */
  delivered: string[];
  /** consumers that already held this (cell, idempotency key) — re-delivery, not a second apply */
  deduped: string[];
}

export interface FanOutOptions {
  /** "always" (default) records the envelope in the output feed; "if-new" only when someone got it —
   *  for the pulse, whose timer may re-fire inside one time bucket. */
  recordOutput?: "always" | "if-new";
  /** nobody is offered it before this has passed */
  afterMs?: number;
}

export function fanOut(delivery: DeliveryPort, registry: AnyRegistry, fromCell: string, env: Envelope, opts: FanOutOptions = {}): FanOut {
  const wire = { idemKey: idemOf(env), type: typeOf(env), body: JSON.stringify(env) };
  // A cell never feeds itself its own output. One it sends for later is something else: a note to itself, "look again
  // tomorrow", declared in both lists of its manifest like any other wire.
  const { afterMs = 0 } = opts;
  const consumers = registry
    .consumersOf(wire.type)
    .map((c) => c.name)
    .filter((name) => name !== fromCell || afterMs > 0);
  const delivered: string[] = [];
  const deduped: string[] = [];
  for (const name of consumers) {
    if (delivery.enqueue(name, wire, afterMs)) delivered.push(name);
    else deduped.push(name);
  }
  if ((opts.recordOutput ?? "always") === "always" || delivered.length > 0) delivery.recordOutput(fromCell, wire);
  return { consumers, delivered, deduped };
}
