// The console page. Everything here is a judgement about what a person needs at a glance, and nothing
// here is a measurement: the numbers arrived as data from the `look` step.
//
// The three things it puts first are the three that cost money or time when nobody notices them:
// dead letters, work waiting for a person, and spend against the ceiling. Backlog comes next, because a
// growing queue is how a small outage becomes a large bill.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ago = (nowMs, ts) => {
  if (!ts) return "never";
  const ms = nowMs - Date.parse(ts);
  if (!Number.isFinite(ms)) return "?";
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
};

/**
 * The nav, projected from the [ui] declarations rather than from a list anybody maintains.
 *
 * The links are RELATIVE. A tab used to carry a host and a port, which is how v2 ended up with two tabs
 * pointing at dead ports for a week; the organism has one door now and mounts each cell at
 * `/cell/<name>/`, so there is nothing in a link that can go stale.
 */
const groupRank = (g) => (g === "core" ? 0 : g === undefined ? 1 : 2);

export function tabs(view) {
  return (view?.cells ?? [])
    .filter((c) => c.ui?.tab)
    // group first: `order` only means anything inside a group, and two cartridges from two authors both
    // call themselves order = 1
    .sort((a, b) => groupRank(a.ui.group) - groupRank(b.ui.group) || (a.ui.order ?? 99) - (b.ui.order ?? 99) || a.name.localeCompare(b.name))
    .map((c) => ({ name: c.name, tab: c.ui.tab, icon: c.ui.icon ?? "", url: `/cell/${c.name}/` }));
}

const row = (c, nowMs) => `<tr>
  <td><a href="/cell/cell-page/?cell=${encodeURIComponent(c.name)}"><b>${esc(c.name)}</b></a><div class="muted">${esc(c.domain)} · ${esc(c.workflow)}${c.version ? ` · v${esc(c.version)}` : ""}</div></td>
  <td class="${c.backlog > 0 ? "warnc" : "muted"}">${c.backlog}${c.maxRunsPerHour ? `<div class="muted">${c.runsLastHour}/${c.maxRunsPerHour} per h</div>` : ""}</td>
  <td class="${c.dead > 0 ? "badc" : "muted"}">${c.dead}</td>
  <td class="${c.waitingForAPerson > 0 ? "warnc" : "muted"}">${c.waitingForAPerson}</td>
  <td class="muted">${esc(ago(nowMs, c.lastEventTs))}</td>
</tr>`;

export function renderDashboard(view, nowMs) {
  const t = view?.totals ?? { cells: 0, backlog: 0, dead: 0, waitingForAPerson: 0, spentUsd: 0, limitUsd: 0, disabled: 0 };
  const cells = [...(view?.cells ?? [])].sort((a, b) => b.dead - a.dead || b.waitingForAPerson - a.waitingForAPerson || a.name.localeCompare(b.name));
  const nav = tabs(view)
    .map((x) => `<a class="nav" href="${esc(x.url)}">${esc(x.icon)} ${esc(x.tab)}</a>`)
    .join("");
  const counted = t.assumedUsd ?? 0;
  const pct = t.limitUsd > 0 ? Math.min(100, Math.round(((t.spentUsd + counted) / t.limitUsd) * 100)) : 0;
  const money = [
    `из $${t.limitUsd.toFixed(2)}`,
    counted ? `ещё $${counted.toFixed(2)} занято: цена неизвестна` : "",
    t.dayLimitUsd !== undefined ? `до $${t.dayLimitUsd.toFixed(2)} в сутки` : "",
  ].filter(Boolean).join(" · ");

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · обзор</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--warn:#d29922;--bad:#f85149;--ok:#3fb950}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:1000px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;margin:20px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}.nav{font-size:12px;margin-left:12px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:10px;overflow-x:auto}
.totals{display:flex;gap:28px;flex-wrap:wrap}.tot b{font-size:20px}.tot span{color:var(--muted);font-size:12px;display:block}
table{border-collapse:collapse;width:100%}th{color:var(--muted);text-align:left;font-weight:normal;font-size:12px}
th,td{padding:6px 8px;border-top:1px solid var(--border);vertical-align:top}thead th{border-top:0}
.bar{height:6px;background:var(--border);border-radius:3px;overflow:hidden;margin-top:6px;width:180px}
.bar i{display:block;height:100%;background:${pct > 85 ? "var(--bad)" : "var(--ok)"}}
.muted{color:var(--muted)}.warnc{color:var(--warn)}.badc{color:var(--bad)}.okc{color:var(--ok)}
</style></head><body>
<h1>🧬 обзор <span class="muted">${t.cells} клеток${t.disabled ? ` · ещё ${t.disabled} выключено в этой установке` : ""}</span>${nav}</h1>
<div class="card totals">
  <div class="tot"><b class="${t.dead ? "badc" : "okc"}">${t.dead}</b><span>в мёртвых письмах</span></div>
  <div class="tot"><b class="${t.waitingForAPerson ? "warnc" : "okc"}">${t.waitingForAPerson}</b><span>ждёт человека</span></div>
  <div class="tot"><b class="${t.backlog ? "warnc" : "muted"}">${t.backlog}</b><span>в очередях</span></div>
  <div class="tot"><b>$${t.spentUsd.toFixed(2)}</b><span>${money}<div class="bar"><i style="width:${pct}%"></i></div></span></div>
</div>
<h2>Клетки</h2>
<div class="card"><table>
<thead><tr><th>клетка</th><th>очередь</th><th>мёртвые</th><th>ждёт человека</th><th>последнее событие</th></tr></thead>
<tbody>${cells.map((c) => row(c, nowMs)).join("") || `<tr><td colspan="5" class="muted">реестр пуст</td></tr>`}</tbody>
</table></div>
<div class="muted">страница только читает: она ничего не пишет в мир, поэтому её можно перезагружать сколько угодно</div>
<script>
// the journal stream: something happened, so what is on screen is already old
new EventSource("events").onmessage = () => { document.title = "• stem-cell · обзор"; };
</script></body></html>`;
}

export default async function draw(ctx) {
  const view = ctx.state.look;
  const dir = ctx.paths.cellOut;
  mkdirSync(dir, { recursive: true });
  const page = join(dir, "dashboard.html");
  const state = join(dir, "state.json");
  writeFileSync(page, renderDashboard(view, Date.now()));
  writeFileSync(state, JSON.stringify(view ?? {}, null, 2));
  return {
    output: { cells: view?.totals?.cells ?? 0, dead: view?.totals?.dead ?? 0, waiting: view?.totals?.waitingForAPerson ?? 0 },
    evidence: [page, state],
  };
}
