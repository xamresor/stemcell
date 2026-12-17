// draw — the revision page. Pure rendering; every value is escaped; the only script is the submit button.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const STATUS = { covered: "okc", partial: "warnc", missing: "badc" };

export function renderRevision(s) {
  const rows = s.rows ?? [];
  const verdictOf = new Map((s.audit?.verdicts ?? []).map((v) => [v.id, v]));
  const proposals = s.audit?.proposals ?? [];
  const nav = `<a class="nav" href="/cell/dashboard/">← обзор</a><a class="nav" href="/cell/human-inbox/">✋ входящие</a>`;

  const rowsTable = rows.length
    ? `<table><thead><tr><th>id</th><th>требование</th><th>слова владельца</th><th>аудит</th><th>чем</th></tr></thead><tbody>${rows.map((r) => {
        const v = verdictOf.get(r.id);
        const st = v ? `<span class="${STATUS[v.status] ?? ""}" title="${esc(v.why)}">${esc(v.status)}</span>` : `<span class="muted">${r.implicit ? "вопрос" : "не проверено"}</span>`;
        const by = v?.by?.length ? v.by.map((c) => `<a href="/cell/cell-page/?cell=${encodeURIComponent(c)}"><code>${esc(c)}</code></a>`).join(" ") : `<span class="muted">—</span>`;
        return `<tr><td><code>${esc(r.id)}</code></td><td>${esc(r.requirement)}</td><td class="muted">«${esc(r.quote)}»</td><td>${st}</td><td>${by}</td></tr>`;
      }).join("")}</tbody></table>`
    : `<div class="muted">требований пока нет — опишите программу выше и сохраните</div>`;

  const propList = proposals.length
    ? `<table><thead><tr><th>предложение</th><th>для</th><th>что</th><th>решение</th></tr></thead><tbody>${proposals.map((p) => {
        const d = s.decisions?.[p.decision];
        const fate = d ? `<span class="${d.chose === "approve" ? "okc" : "muted"}">${esc(d.chose)}</span> <span class="muted">${esc(d.by)}</span>` : `<a href="/cell/human-inbox/">ждёт визы</a>`;
        const what = p.kind === "forge" ? `<b>forge</b> <code>${esc(p.name)}</code> — ${esc(p.purpose)}<div class="muted">takes ${esc(p.consumes.join(", "))} → gives ${esc(p.produces.join(", "))}</div>` : `<b>${esc(p.kind)}</b> <a href="/cell/cell-page/?cell=${encodeURIComponent(p.cell)}"><code>${esc(p.cell)}</code></a> — ${esc(p.what)}`;
        return `<tr><td>${what}</td><td class="muted">${esc((p.for ?? []).join(", ") || "—")}</td><td class="muted"><code>${esc(p.decision)}</code></td><td>${fate}</td></tr>`;
      }).join("")}</tbody></table>`
    : s.audit ? `<div class="okc">аудит: всё, что написано, покрыто — предложений нет</div>` : `<div class="muted">аудита ещё не было</div>`;

  const c = s.audit?.counts;
  const counters = c ? `<div class="card"><span class="pill okc">покрыто ${c.covered ?? 0}</span><span class="pill warnc">частично ${c.partial ?? 0}</span><span class="pill badc">нет ${c.missing ?? 0}</span><span class="pill">предложений ${c.proposals ?? 0}</span>${c.problems ? `<span class="pill muted">отклонено проверкой ${c.problems}</span>` : ""}</div>` : "";
  const redactions = (s.redactions ?? []).length ? `<div class="warnc">в тексте были скрыты секреты: ${s.redactions.map((r) => `${esc(r.kind)} ×${r.count}`).join(", ")} — значения не сохранены</div>` : "";
  const problems = (s.problems ?? []).length ? `<details><summary class="muted">строки, отклонённые проверкой (${s.problems.length})</summary><ul>${s.problems.map((p) => `<li class="muted">${esc(p)}</li>`).join("")}</ul></details>` : "";

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>stem-cell · ревизия</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--warn:#d29922;--bad:#f85149;--ok:#3fb950;--accent:#58a6ff}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:1100px}
h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;margin:22px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.06em}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}.nav{font-size:12px;margin-left:12px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:10px;overflow-x:auto}
.muted{color:var(--muted)}.okc{color:var(--ok)}.warnc{color:var(--warn)}.badc{color:var(--bad)}
code{background:rgba(110,118,129,.2);padding:1px 5px;border-radius:4px;font-size:12.5px}
table{border-collapse:collapse;width:100%}th{color:var(--muted);text-align:left;font-weight:normal;font-size:12px}
th,td{padding:6px 8px;border-top:1px solid var(--border);vertical-align:top}thead th{border-top:0}
textarea{width:100%;min-height:180px;background:var(--bg);color:var(--fg);border:1px solid var(--border);border-radius:8px;padding:10px;font:13px/1.5 ui-monospace,monospace;resize:vertical}
button{background:var(--accent);color:#0d1117;border:0;border-radius:8px;padding:8px 14px;font:600 13px ui-monospace,monospace;cursor:pointer}button:disabled{opacity:.5}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid var(--border);margin-right:6px}
#msg{margin-left:12px;font-size:12px}
</style></head><body>
<h1>📝 ревизия ${s.version ? `<span class="muted">· версия ${s.version}${s.by ? ` · ${esc(s.by)}` : ""}</span>` : ""} ${nav}</h1>
<h2>что эта машина должна делать</h2>
<div class="card">
<textarea id="text" placeholder="Опишите программу обычными словами: что она должна делать, для кого, что нельзя. Каждое предложение станет требованием с вашими словами.">${esc(s.text)}</textarea>
<div style="margin-top:8px"><button id="save">Сохранить ревизию</button><span id="msg" class="muted"></span></div>
<div class="muted" style="margin-top:6px">после сохранения текст становится списком требований (ваши слова — дословно), затем аудит сверяет его с клетками и кладёт предложения во входящие. Требование снимается только правкой этого текста.</div>
${redactions}
</div>
<h2>требования</h2>${counters}<div class="card">${rowsTable}${problems}</div>
<h2>предложения</h2><div class="card">${propList}</div>
<script>
"use strict";
const btn=document.getElementById("save"),ta=document.getElementById("text"),msg=document.getElementById("msg");
btn.onclick=async()=>{const text=ta.value.trim();if(!text){msg.textContent="пустой текст";return;}
btn.disabled=true;msg.textContent="отправляю…";
const key="revision:"+Date.now();const headers={"content-type":"application/json","idempotency-key":key};
const token=localStorage.getItem("stem-cell.token");if(token)headers["authorization"]="Bearer "+token;
try{const r=await fetch("submit",{method:"POST",headers,body:JSON.stringify({text,by:"owner",source:key})});
msg.textContent=r.ok?"принято: манифест и аудит появятся здесь через минуту-две (страница обновится)":"отказ "+r.status+" — "+(await r.text()).slice(0,200);
}catch(e){msg.textContent="ошибка: "+e;}finally{btn.disabled=false;}};
</script></body></html>`;
}

export default async (ctx) => {
  const s = ctx.state.remember ?? {};
  const html = renderRevision(s);
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "revision.html");
  writeFileSync(page, html);
  return { output: { version: s.version ?? 0, rows: (s.rows ?? []).length, proposals: (s.audit?.proposals ?? []).length }, evidence: [page] };
};
