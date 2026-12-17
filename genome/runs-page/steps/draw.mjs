// draw — the `runs` observation → one page. Pure rendering; every value reaches the page escaped.
//
// One row per run, newest first: when, which cell, how it ended, how long, what it cost. The newest few are
// open; the rest fold, and each holds its steps — who did the step (code or the model), how long, what it
// cost, and the note the step left. The numbers are layer 2's: this file adds nothing up.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (nowMs, iso) => {
  if (!iso) return "—";
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const money = (v) => (!v ? "—" : `$${Number(v).toFixed(v >= 1 ? 2 : 3)}`);
const dur = (ms) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);
const qs = (q) => {
  const p = Object.entries(q).filter(([, v]) => v !== undefined && v !== "");
  return p.length ? `?${p.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}` : "./";
};
const LABEL = { ok: "ok", needs_human: "needs a person", failed: "failed", skipped: "skipped" };

function stepRow(s) {
  const marks = [s.replayed ? "replayed" : "", s.shadowMatched === true ? "shadow matched" : s.shadowMatched === false ? "shadow differed" : ""].filter(Boolean).join(" · ");
  return `<tr><td><code>${esc(s.step)}</code></td><td><span class="ex ex-${esc(s.executor)}">${esc(s.executor)}</span></td><td><span class="st st-${esc(s.status)}">${esc(LABEL[s.status] ?? s.status)}</span></td><td class="num">${esc(dur(s.ms))}</td><td class="num">${esc(money(s.costUsd))}</td><td class="muted">${esc(s.note ?? "")}${marks ? `<div>${esc(marks)}</div>` : ""}</td></tr>`;
}

function runBlock(r, nowMs, open) {
  return `<details class="run"${open ? " open" : ""}><summary><span class="when" title="${esc(r.startedAt)}">${esc(ago(nowMs, r.startedAt))}</span><a href="${esc(qs({ cell: r.cell }))}"><b>${esc(r.cell)}</b></a><span class="st st-${esc(r.status)}">${esc(LABEL[r.status])}</span><span class="num">${esc(dur(r.ms))}</span><span class="num">${esc(money(r.costUsd))}</span><span class="muted">${r.steps.length} step${r.steps.length === 1 ? "" : "s"} · <code>${esc(r.runId)}</code></span></summary>
<table><thead><tr><th>step</th><th>who</th><th>outcome</th><th class="num">time</th><th class="num">cost</th><th>note</th></tr></thead><tbody>${r.steps.map(stepRow).join("")}</tbody></table></details>`;
}

export function renderRuns(view, nowMs, opts = {}) {
  const q = opts.query ?? {};
  const t = view?.totals ?? { runs: 0, ok: 0, needsHuman: 0, failed: 0, costUsd: 0 };
  const runs = view?.runs ?? [];
  const openFirst = opts.openFirst ?? 3;
  const filter = (label, next) => {
    const on = Object.entries(next).every(([k, v]) => (q[k] ?? "") === (v ?? ""));
    return `<a class="f${on ? " on" : ""}" href="${esc(qs({ ...q, ...next }))}">${esc(label)}</a>`;
  };
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>stem-cell · runs</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--warn:#d29922;--bad:#f85149;--ok:#3fb950;--accent:#58a6ff}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:1100px}
h1{font-size:18px;margin:0 0 10px}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.muted{color:var(--muted)}code{background:rgba(110,118,129,.2);padding:1px 5px;border-radius:4px;font-size:12px}
.bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:12px}
.f{padding:2px 10px;border:1px solid var(--border);border-radius:12px;font-size:12px;color:var(--fg)}.f.on{border-color:var(--accent);color:var(--accent)}
.totals{margin:0 0 12px;color:var(--muted)}.totals b{color:var(--fg)}
details.run{background:var(--panel);border:1px solid var(--border);border-radius:10px;margin-bottom:8px}
details.run summary{cursor:pointer;padding:9px 12px;display:grid;grid-template-columns:90px minmax(140px,1fr) 130px 80px 80px minmax(160px,2fr);gap:10px;align-items:center}
details.run table{border-collapse:collapse;width:100%;font-size:13px}details.run th{color:var(--muted);text-align:left;font-weight:normal;font-size:12px}
details.run th,details.run td{padding:5px 12px;border-top:1px solid var(--border);vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums}.when{color:var(--muted)}
.st{font-size:12px}.st-ok{color:var(--ok)}.st-needs_human{color:var(--warn)}.st-failed{color:var(--bad)}.st-skipped{color:var(--muted)}
.ex{padding:0 7px;border-radius:10px;font-size:12px;border:1px solid var(--border)}.ex-ai,.ex-shadow,.ex-replay{color:#d2a8ff;border-color:#d2a8ff}.ex-code{color:var(--ok);border-color:var(--ok)}
@media (max-width:700px){details.run summary{grid-template-columns:1fr 1fr}}
</style></head><body>`;
  const nav = `<a href="/cell/dashboard/" style="font-size:12px;margin-left:12px">← overview</a>`;
  const bar = `<div class="bar">${filter("all", { status: "" })}${filter("failed", { status: "failed" })}${filter("needs a person", { status: "needs_human" })}${filter("ok", { status: "ok" })}
<span class="muted" style="margin-left:8px">cell:</span>${filter("any", { cell: "" })}${(view?.cells ?? []).map((c) => filter(c, { cell: c })).join("")}
${view?.pageRuns ? (q.pages === "1" ? filter("hide page renders", { pages: "" }) : `<a class="f" href="${esc(qs({ ...q, pages: "1" }))}">+ ${view.pageRuns} page renders</a>`) : ""}</div>`;
  const totals = `<p class="totals"><b>${t.runs}</b> runs · <span class="st-ok">${t.ok} ok</span> · <span class="st-needs_human">${t.needsHuman} need a person</span> · <span class="st-failed">${t.failed} failed</span> · cost <b>${esc(money(t.costUsd) === "—" ? "$0" : money(t.costUsd))}</b></p>`;
  const body = runs.length
    ? runs.map((r, i) => runBlock(r, nowMs, i < openFirst)).join("\n")
    : `<p class="muted">No runs yet${q.cell || q.status ? " for this filter" : ""}. A run appears here as soon as a cell takes its first message.</p>`;
  return `${head}<h1>⏱ Runs ${nav}</h1>${bar}${totals}${body}</body></html>`;
}

export default async (ctx) => {
  const view = ctx.state.look;
  const query = (ctx.input?.query ?? {});
  const html = renderRuns(view, Date.now(), { query, openFirst: ctx.config?.openFirst });
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "runs.html");
  writeFileSync(page, html);
  return { output: { runs: view?.runs?.length ?? 0 }, evidence: [page] };
};
