// NOT Aegis. A stand-in that speaks the gate's two doors, so `npm test` needs no Python.
// It keeps the same promises in the simplest way; the real gate is ../gate.py.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

interface Signed { signature?: string }
interface Source { project?: string; file?: { sha256?: string }; git?: Signed; blame?: Signed }
interface Provenance { sources?: Source[]; projects?: { project: string; channel: string }[] }
interface Trust { level: string; reason?: string }
interface Payment { invoice: string; [field: string]: unknown }
/** What the two doors are asked. One shape, because each door reads only its own fields. */
interface Question { op: string; meta?: { "ki/provenance"?: Provenance }; payment?: Payment; trust?: Trust; digest?: string; accept?: boolean }
type Answer = Record<string, unknown>;

const work = process.argv[2]!;
mkdirSync(join(work, "verdict"), { recursive: true });
mkdirSync(join(work, "pay"), { recursive: true });
mkdirSync(join(work, "gate"), { recursive: true });
const tainted = new Set<string>();
const held = new Map<string, Answer>();
const decided = new Map<string, boolean>();
const sent = new Map<string, string>(); // invoice → digest

function verdict(q: Question): Answer {
  const from = q.meta?.["ki/provenance"];
  const src = from?.sources ?? [];
  const channel = (s: Source) => from?.projects?.find((p) => p.project === s.project)?.channel;
  const bad = (s: Source) =>
    channel(s) !== "git" ? "LOW_DISALLOWED_CHANNEL"
    : s.file?.sha256 !== undefined && tainted.has(s.file.sha256) ? "LOW_TAINTED_CONTENT_HASH"
    : s.git?.signature !== "good" || s.blame?.signature !== "good" ? "LOW_UNSIGNED_COMMIT" : undefined;
  const reasons = src.map((s) => ({ s, why: bad(s) })).filter((x) => x.why);
  for (const { s } of reasons) if (s.file?.sha256) tainted.add(s.file.sha256);
  return src.length && !reasons.length ? { level: "high", reason: "OK" } : { level: "low", reason: reasons[0]?.why ?? "LOW_MISSING_PROVENANCE" };
}

function pay(q: Question): Answer {
  if (!q.payment || !/^[A-Z0-9][A-Z0-9./_-]{0,63}$/.test(q.payment.invoice)) return { status: "refused", reason: "MALFORMED_PAYMENT" };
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
function decide(q: Question): Answer {
  if (q.digest === undefined || !held.delete(q.digest)) return { error: "nothing waits under this digest" };
  decided.set(q.digest, q.accept === true);
  return { ok: true };
}

const door = (path: string, ops: Record<string, (q: Question) => Answer>) =>
  new Promise<void>((ok) =>
    createServer((s) => {
      s.on("error", () => {});
      s.once("data", (d) => {
        const q = JSON.parse(String(d)) as Question;
        s.end(JSON.stringify(ops[q.op]?.(q) ?? { error: "unknown question" }) + "\n");
      });
    }).listen(path, ok));
await door(join(work, "verdict", "verdict.sock"), { verdict });
await door(join(work, "pay", "pay.sock"), { pay });
await door(join(work, "gate", "operator.sock"), { pending, decide });
console.log("gate ready");
