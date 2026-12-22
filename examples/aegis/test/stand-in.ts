// NOT Aegis. A stand-in that speaks the gate's two doors, so `npm test` needs no Python.
// It keeps the same promises in the simplest way; the real gate is ../gate.py.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

type Any = Record<string, any>;
const work = process.argv[2]!;
mkdirSync(join(work, "verdict"), { recursive: true });
mkdirSync(join(work, "pay"), { recursive: true });
mkdirSync(join(work, "gate"), { recursive: true });
const tainted = new Set<string>();
const held = new Map<string, Any>();
const decided = new Map<string, boolean>();
const sent = new Map<string, string>(); // invoice → digest

function verdict(q: Any): Any {
  const src: Any[] = q.meta?.["ki/provenance"]?.sources ?? [];
  const channel = (s: Any) => q.meta["ki/provenance"].projects.find((p: Any) => p.project === s.project)?.channel;
  const bad = (s: Any) =>
    channel(s) !== "git" ? "LOW_DISALLOWED_CHANNEL"
    : tainted.has(s.file?.sha256) ? "LOW_TAINTED_CONTENT_HASH"
    : s.git?.signature !== "good" || s.blame?.signature !== "good" ? "LOW_UNSIGNED_COMMIT" : undefined;
  const reasons = src.map((s) => ({ s, why: bad(s) })).filter((x) => x.why);
  for (const { s } of reasons) if (s.file?.sha256) tainted.add(s.file.sha256);
  return src.length && !reasons.length ? { level: "high", reason: "OK" } : { level: "low", reason: reasons[0]?.why ?? "LOW_MISSING_PROVENANCE" };
}

function pay(q: Any): Any {
  if (!/^[A-Z0-9][A-Z0-9./_-]{0,63}$/.test(q.payment.invoice)) return { status: "refused", reason: "MALFORMED_PAYMENT" };
  const digest = createHash("sha256").update(JSON.stringify(q.payment, Object.keys(q.payment).sort())).digest("hex");
  const before = sent.get(q.payment.invoice);
  if (before) return before === digest ? { status: "sent", digest, replayed: true } : { status: "refused", reason: "INVOICE_ALREADY_PAID" };
  if (decided.get(digest) === false) return { status: "declined" };
  if (!decided.get(digest) && q.trust?.level !== "high") {
    held.set(digest, { payment: q.payment, trust: q.trust, reason: "DENY_TAINTED_EGRESS" });
    return { status: "held", reason: "DENY_TAINTED_EGRESS", digest };
  }
  sent.set(q.payment.invoice, digest);
  appendFileSync(join(work, "gate", "bank.jsonl"), JSON.stringify(q.payment) + "\n");
  return { status: "sent", digest, replayed: false };
}

const pending = () => ({ pending: [...held].map(([digest, h]) => ({ digest, ...h })) });
function decide(q: Any): Any {
  if (!held.delete(q.digest)) return { error: "nothing waits under this digest" };
  decided.set(q.digest, q.accept === true);
  return { ok: true };
}

const door = (path: string, ops: Record<string, (q: Any) => Any>) =>
  new Promise<void>((ok) =>
    createServer((s) => {
      s.on("error", () => {});
      s.once("data", (d) => {
        const q = JSON.parse(String(d));
        s.end(JSON.stringify(ops[q.op]?.(q) ?? { error: "unknown question" }) + "\n");
      });
    }).listen(path, ok));
await door(join(work, "verdict", "verdict.sock"), { verdict });
await door(join(work, "pay", "pay.sock"), { pay });
await door(join(work, "gate", "operator.sock"), { pending, decide });
console.log("gate ready");
