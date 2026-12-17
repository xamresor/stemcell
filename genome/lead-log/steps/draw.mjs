// step "draw" — the ledger page. Judgement about what a person needs to see per listing; every number and
// every word on it arrived as data from `look` (the leads view) and `remember` (decisions off the wire).
//
// Order: newest verdict first — the question this page answers is "what came in and what happened to it",
// and what came in last is what a person has not seen yet. A `?fit=keep|drop` query narrows the table;
// the counts on top always describe the whole ledger, so a filter cannot make the organism look busier
// or quieter than it is.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listingOf } from "./remember.mjs";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const when = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return esc(iso);
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
};

const oneLine = (s, n = 110) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Join the view with the decisions the wire brought; a listing without a decision is honestly "нет". */
export function ledger(view, decisions) {
  const byListing = new Map();
  for (const d of Object.values(decisions ?? {})) {
    const lid = listingOf(d.id);
    if (lid) byListing.set(lid, d);
  }
  return (view?.listings ?? []).map((l) => ({ ...l, decision: byListing.get(l.id) }));
}

function decisionCell(d, hasLetter) {
  if (!d) return hasLetter ? `<span class="warnc">ждёт решения</span>` : `<span class="muted">—</span>`;
  const chose = esc(d.chose ?? "?");
  const cls = d.chose === "send" ? "okc" : d.chose === "drop" ? "badc" : "warnc";
  const who = d.decidedBy ? ` <span class="muted">· ${esc(d.decidedBy)}</span>` : "";
  const at = d.decidedAt ? ` <span class="muted">${when(d.decidedAt)}</span>` : "";
  const did = d.didInstead && d.didInstead !== d.chose ? `<div class="muted">по факту: ${esc(d.didInstead)}</div>` : "";
  return `<span class="${cls}">${chose}</span>${who}${at}${did}`;
}

function row(l) {
  const title = l.title ? oneLine(l.title, 90) : l.id;
  const link = l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(title)}</a>` : esc(title);
  const src = l.source ? `<div class="muted">${esc(l.source)} · ${esc(l.id)}</div>` : `<div class="muted">${esc(l.id)}</div>`;
  const fit = l.fit === "keep" ? `<span class="okc">keep</span>` : `<span class="muted">drop</span>`;
  const why = l.why ? `<div class="muted">${esc(oneLine(l.why, 140))}</div>` : "";
  const pay = l.pay && l.pay !== "unknown" ? `<div class="muted">оплата: ${esc(l.pay)}</div>` : "";
  let letter = `<span class="muted">—</span>`;
  if (l.letter) {
    const body = l.letter.text ? `<details><summary>${esc(oneLine(l.letter.subject, 70))}</summary><pre>${esc(l.letter.text)}</pre></details>` : esc(oneLine(l.letter.subject, 70));
    letter = `${body}<div class="muted">${when(l.letter.at)}</div>`;
  } else if (l.rejected?.length) {
    letter = `<span class="badc">черновик отклонён</span><div class="muted">${esc(oneLine(l.rejected.join("; "), 140))}</div>`;
  }
  return `<tr>
  <td class="muted nowrap">${when(l.judgedAt)}</td>
  <td>${link}${src}</td>
  <td>${fit}${why}${pay}</td>
  <td>${letter}</td>
  <td>${decisionCell(l.decision, Boolean(l.letter))}</td>
</tr>`;
}

export function renderLeads(view, decisions, query = {}) {
  const c = view?.counts ?? { judged: 0, keep: 0, drop: 0, drafted: 0, rejected: 0 };
  const all = ledger(view, decisions);
  const fit = query.fit === "keep" || query.fit === "drop" ? query.fit : undefined;
  const rows = fit ? all.filter((l) => l.fit === fit) : all;
  const decided = all.filter((l) => l.decision).length;
  const waiting = all.filter((l) => l.letter && !l.decision).length;
  const filter = (v, label) => (fit === v ? `<b>${label}</b>` : `<a href="?${v ? `fit=${v}` : ""}">${label}</a>`);

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · заявки</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--warn:#d29922;--bad:#f85149;--ok:#3fb950}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:1200px}
h1{font-size:18px;margin:0 0 4px}a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}.nav{font-size:12px;margin-left:12px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:10px;overflow-x:auto}
.totals{display:flex;gap:28px;flex-wrap:wrap}.tot b{font-size:20px}.tot span{color:var(--muted);font-size:12px;display:block}
table{border-collapse:collapse;width:100%}th{color:var(--muted);text-align:left;font-weight:normal;font-size:12px}
th,td{padding:6px 8px;border-top:1px solid var(--border);vertical-align:top}thead th{border-top:0}
.muted{color:var(--muted)}.warnc{color:var(--warn)}.badc{color:var(--bad)}.okc{color:var(--ok)}.nowrap{white-space:nowrap}
details summary{cursor:pointer}pre{white-space:pre-wrap;font:inherit;margin:6px 0 0;padding:8px;background:var(--bg);border:1px solid var(--border);border-radius:6px;max-width:520px}
.filters{font-size:12px;margin:0 0 8px}.filters a,.filters b{margin-right:10px}
</style></head><body>
<h1>📋 заявки <span class="muted">${c.judged} объявлений</span><a class="nav" href="../dashboard/">🧬 Обзор</a><a class="nav" href="../human-inbox/">✋ Входящие</a></h1>
<div class="card totals">
  <div class="tot"><b class="okc">${c.keep}</b><span>keep</span></div>
  <div class="tot"><b class="muted">${c.drop}</b><span>drop</span></div>
  <div class="tot"><b>${c.drafted}</b><span>писем написано</span></div>
  <div class="tot"><b class="${waiting ? "warnc" : "muted"}">${waiting}</b><span>ждут решения</span></div>
  <div class="tot"><b>${decided}</b><span>решено</span></div>
  ${view?.latestJudgedAt ? `<div class="tot"><b class="muted" style="font-size:14px">${when(view.latestJudgedAt)}</b><span>последний триаж</span></div>` : ""}
</div>
<div class="filters">${filter(undefined, "все")}${filter("keep", "только keep")}${filter("drop", "только drop")}</div>
<div class="card"><table>
<thead><tr><th>когда</th><th>объявление</th><th>вердикт</th><th>письмо</th><th>решение</th></tr></thead>
<tbody>${rows.map(row).join("") || `<tr><td colspan="5" class="muted">пока ничего не судили — записи появятся после первого прогона lead-triage</td></tr>`}</tbody>
</table></div>
<div class="muted">страница только читает: вердикты и письма — из записей шагов, решения — с шины; она ничего не пишет в мир</div>
<script>
new EventSource("events").onmessage = () => { document.title = "• stem-cell · заявки"; };
</script></body></html>`;
}

export default async function draw(ctx) {
  const view = ctx.state.look;
  const decisions = ctx.state.remember?.decisions ?? {};
  const query = (ctx.input && typeof ctx.input.query === "object" && ctx.input.query) || {};
  const dir = ctx.paths.cellOut;
  mkdirSync(dir, { recursive: true });
  const page = join(dir, "leads.html");
  const state = join(dir, "state.json");
  writeFileSync(page, renderLeads(view, decisions, query));
  writeFileSync(state, JSON.stringify({ ...(view ?? {}), decisions }, null, 2));
  return {
    output: { judged: view?.counts?.judged ?? 0, drafted: view?.counts?.drafted ?? 0, decided: Object.keys(decisions).length },
    evidence: [page, state],
  };
}
