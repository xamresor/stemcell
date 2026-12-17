// The one place code-graph shells out to graphify. Read-only queries over a prebuilt graph
// (no writes, no network) — so this is not a declared effect, same posture as the dashboard
// reading a budget ledger. Untrusted inputs (the query string) are passed as argv, never a
// shell string, so nothing is interpretable as a command.
import { execFile } from "node:child_process";

export type QueryKind = "explain" | "path" | "affected" | "query";

export interface GraphifyResult {
  ok: boolean;
  out: string;
}

/** run graphify with argv (never a shell string) and a hard timeout. */
export function graphify(args: string[], timeoutMs = 15000): Promise<GraphifyResult> {
  return new Promise((resolve) => {
    execFile("graphify", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = (stdout ?? "").toString();
      if (err) resolve({ ok: false, out: (out + "\n" + (stderr ?? "").toString() + "\n" + err.message).trim() });
      else resolve({ ok: true, out: out.trim() });
    });
  });
}

/** Build the graphify argv for a query kind. Returns null on missing/invalid inputs. */
export function argvFor(kind: QueryKind, graphPath: string, a: string, b?: string): string[] | null {
  const g = ["--graph", graphPath];
  const A = a.trim();
  if (kind !== "query" && !A) return null;
  switch (kind) {
    case "explain":
      return ["explain", A, ...g];
    case "affected":
      return ["affected", A, ...g];
    case "path":
      if (!b || !b.trim()) return null;
      return ["path", A, b.trim(), ...g];
    case "query":
      return ["query", A || "", ...g];
    default:
      return null;
  }
}

export async function runQuery(
  kind: QueryKind,
  graphPath: string,
  a: string,
  b: string | undefined,
  timeoutMs: number,
): Promise<GraphifyResult> {
  const argv = argvFor(kind, graphPath, a, b);
  if (!argv) return { ok: false, out: `bad query: kind=${kind} needs ${kind === "path" ? "two symbols" : "a symbol"}` };
  return graphify(argv, timeoutMs);
}
