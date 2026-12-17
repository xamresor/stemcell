// The one place doc-search shells out to qmd. Read-only search over a prebuilt collection
// (no writes, no external service with the on-device backend) — not a declared effect, same
// posture as the dashboard reading a projection. The query string is passed as argv, never a
// shell string.
import { execFile } from "node:child_process";

export type SearchMode = "fast" | "smart";

export interface DocHit {
  docid?: string;
  score?: number;
  file: string;
  title?: string;
  snippet?: string;
}

// qmd resolves a collection from the local `.qmd/` in its cwd, so every call must run from the
// knowledge-index repo root (where the "kb" collection lives). cwd is threaded from config.
function run(args: string[], timeoutMs: number, cwd?: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile("qmd", args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, cwd }, (err, stdout, stderr) => {
      const out = (stdout ?? "").toString();
      if (err) resolve({ ok: false, out: (out + "\n" + (stderr ?? "").toString() + "\n" + err.message).trim() });
      else resolve({ ok: true, out: out.trim() });
    });
  });
}

/** Collection health from `qmd collection list` — files + freshness. */
export async function health(collection: string, timeoutMs = 8000, cwd?: string): Promise<{ exists: boolean; files?: number; updated?: string }> {
  const r = await run(["collection", "list"], timeoutMs, cwd);
  if (!r.ok) return { exists: false };
  // blocks are "name (qmd://…)\n  Pattern: …\n  Files: N\n  Updated: …"
  const lines = r.out.split("\n");
  let inColl = false;
  let files: number | undefined;
  let updated: string | undefined;
  for (const ln of lines) {
    if (new RegExp(`^${collection}\\s*\\(`).test(ln.trim())) inColl = true;
    else if (/^\S/.test(ln) && ln.includes("(qmd://")) inColl = false;
    if (inColl) {
      const fm = ln.match(/Files:\s*(\d+)/);
      if (fm) files = Number(fm[1]);
      const um = ln.match(/Updated:\s*(.+)$/);
      if (um) updated = um[1]!.trim();
    }
  }
  return {
    exists: files !== undefined || new RegExp(`(^|\\n)${collection}\\s*\\(`).test(r.out),
    // absent is absent: an index that did not answer has no count, and an explicit `undefined` in an
    // optional field is a different thing under exactOptionalPropertyTypes
    ...(files !== undefined ? { files } : {}),
    ...(updated !== undefined ? { updated } : {}),
  };
}

/** Search the collection. fast = BM25 (instant); smart = hybrid+rerank (slower, better). */
export async function search(q: string, collection: string, mode: SearchMode, n: number, timeoutMs: number, cwd?: string): Promise<{ ok: boolean; hits: DocHit[]; raw?: string }> {
  if (!q.trim()) return { ok: true, hits: [] };
  const cmd = mode === "smart" ? "query" : "search";
  const r = await run([cmd, q, "-c", collection, "--format", "json", "-n", String(n)], timeoutMs, cwd);
  if (!r.ok) return { ok: false, hits: [], raw: r.out };
  try {
    const j = JSON.parse(r.out);
    const arr: DocHit[] = Array.isArray(j) ? j : (j.results ?? j.hits ?? []);
    return { ok: true, hits: arr };
  } catch {
    return { ok: false, hits: [], raw: r.out };
  }
}

/** Full document text by qmd file ref (qmd://kb/…) or path. */
export async function getDoc(fileRef: string, timeoutMs: number, cwd?: string): Promise<{ ok: boolean; text: string }> {
  if (!fileRef.trim()) return { ok: false, text: "no file" };
  const r = await run(["get", fileRef], timeoutMs, cwd);
  return { ok: r.ok, text: r.out };
}
