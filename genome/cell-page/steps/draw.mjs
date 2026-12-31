// draw — the `cell` observation → one page. Pure rendering; every value reaches the page escaped.
//
// Sections, in the order a person asks the questions:
//   1. who it is       name · domain · chain · version · on/off here · consumes → produces · effects · needs
//   2. what it is made of   the steps in order (executor, when, module or worker or view), the prompt of every
//                           model step folded under its first lines, the files under steps/, the budget and the
//                           health declarations
//   3. how it is set up     the merged config, secrets already "•••" by key, and which layers contributed
//   4. what it has done     the run records newest first, then the last journal events
//   5. what it waits for    open items for a person
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (nowMs, iso) => {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
};
const money = (v) => (v === undefined || v === null ? "—" : `$${Number(v).toFixed(v >= 1 ? 2 : 3)}`);
const list = (a) => (a && a.length ? a.map((x) => `<code>${esc(x)}</code>`).join(" ") : `<span class="muted">—</span>`);

const BACK = { differs: "он начал расходиться с ней", question: "её теперь спрашивают иначе", goal: "владелец поднял цель" };

/** So many tries in a row have brought nothing, and nobody tries any more: how much of this step code can really give. */
function givenUp(c) {
  if (!c?.givenUp || c.state === "off") return "";
  const tries = `попыток подряд без пользы ${c.misses}`;
  return `<div class="warnc">${c.now === undefined ? `кодом этот шаг не становится: ${tries}` : `дальше код не идёт: ${tries}, он даёт ${Math.round(c.now * 100)}% ответов модели`}</div>`;
}

/** Who answers here: the model, or code that was written out of its answers. Silent while there is no code. */
function whoAnswers(c) {
  if (!c) return "";
  const code = c.version ? `код версии ${c.version}` : "черновик кода";
  const shown = `: ${c.checked.judged ? `верно ${c.checked.matched} из ${c.checked.judged}${c.checked.exam ? `, с экзамена из них ${c.checked.exam}` : ""}` : "сравнений ещё нет"}, цель ${c.goal.goal}% из ${c.goal.sample}`;
  const own = `${shown}${c.now !== undefined ? `; в последних прогонах он дал ${Math.round(c.now * 100)}% ответов` : ""}`;
  if (c.back) return `<div class="warnc">снова отвечает модель, ${code} доказывает себя заново (${BACK[c.back]})${shown}</div>`;
  if (c.state === "on") return `<div class="okc">отвечает ${code}${own}; где он не уверен, спрашивают модель</div>`;
  if (c.state === "off") return `<div class="muted">код здесь не отвечает: так решил владелец</div>`;
  return c.version || c.now !== undefined ? `<div class="muted">отвечает модель, ${code} идёт рядом${own}</div>` : "";
}

function stepRow(st, promptChars, learning) {
  const how = st.module ? `module <code>${esc(st.module)}</code>` : st.worker ? `worker <code>${esc(st.worker)}</code>` : st.view ? `view <code>${esc(st.view)}</code>` : st.action ? `action <code>${esc(st.action)}</code>` : st.executor === "ai" ? "the model" : "";
  const flags = [st.when ? `when <code>${esc(st.when)}</code>` : "", st.record ? `record → ${esc(st.record)}` : "", st.shapeOnly ? "shape-only" : ""].filter(Boolean).join(" · ");
  const prompt = st.prompt
    ? st.prompt.length <= promptChars
      ? `<pre>${esc(st.prompt)}</pre>`
      : `<pre>${esc(st.prompt.slice(0, promptChars))}…</pre><details class="prompt"><summary>prompt · ${st.prompt.length} chars</summary><pre>${esc(st.prompt)}</pre></details>`
    : "";
  return `<tr><td><b>${esc(st.name)}</b></td><td><span class="ex ex-${esc(st.executor)}">${esc(st.executor)}</span></td><td>${how}${whoAnswers(learning)}${givenUp(learning)}${flags ? `<div class="muted">${flags}</div>` : ""}${prompt}</td></tr>`;
}

const priceOf = (m) => [m.free ? "даром" : "", m.usdEach ? money(m.usdEach) : "", m.countedEach ? `цена неизвестна, учтено ${money(m.countedEach)}` : "", m.onPlan && !m.usdEach ? "по подписке" : ""].filter(Boolean).join(" + ") || "—";
const agreed = (x) => (x.compared ? `${x.agreed} из ${x.compared}` : "—");

/** Other models on this worker's own questions: who gives the same answer, for how much, how fast. */
function measuredTable(t, nowMs) {
  const row = (name, x, price, time, note) => `<tr><td><b>${esc(name)}</b></td><td>${agreed(x)}</td><td>${price}</td><td class="muted">${time}</td><td class="muted">${note}</td></tr>`;
  const note = (m) => [m.self ? (m.name === t.reference ? "с ней сравнивали" : "сравнивали с её же ответами") : "", m.failed ? `не ответила: ${m.failed}` : "", m.out ? esc(m.out) : ""].filter(Boolean).join(" · ");
  const rows = [
    ...t.models.map((m) => row(m.name, m, esc(priceOf(m)), m.ms === undefined ? "—" : `${(m.ms / 1000).toFixed(1)} с`, note(m))),
    ...(t.code ? [row("код", t.code, "даром", "сразу", "")] : []),
  ];
  return `<div class="card"><div class="muted">шаг <code>${esc(t.step)}</code> · вопросов ${t.cases} · ${esc(ago(nowMs, t.at))} назад · мерили по: ${esc(t.reference)}</div>
<table><thead><tr><th>модель</th><th>согласна</th><th>один ответ</th><th>время</th><th></th></tr></thead><tbody>${rows.join("")}</tbody></table>${t.stopped ? `<div class="warnc">остановлен раньше: ${esc(t.stopped)}</div>` : ""}</div>`;
}

function runRow(r, nowMs) {
  const cls = r.outcome === "ok" ? "okc" : r.outcome === "needs_human" ? "warnc" : "badc";
  return `<tr><td class="muted" title="${esc(r.ts)}">${esc(ago(nowMs, r.ts))}</td><td><span class="${cls}">${esc(r.outcome)}</span></td><td><code>${esc(r.task)}</code>${r.steps ? `<div class="muted">${esc(r.steps)}</div>` : ""}${r.mistakes.length ? `<div class="badc">${esc(r.mistakes.join("; "))}</div>` : ""}</td><td class="muted">${r.evidence}</td><td class="muted">${esc(r.price || "—")}</td><td class="muted">${r.durationMs !== undefined ? `${r.durationMs}ms` : "—"}</td></tr>`;
}

function eventRow(e, nowMs) {
  const cls = e.status === "ok" ? "okc" : e.status === "needs_human" ? "warnc" : e.status === "skipped" ? "muted" : "badc";
  return `<tr><td class="muted">${esc(ago(nowMs, e.ts))}</td><td><code>${esc(e.step)}</code></td><td class="muted">${esc(e.executor)}</td><td><span class="${cls}">${esc(e.status)}</span></td><td class="muted">${e.ms ?? ""}ms${e.price ? ` · ${esc(e.price)}` : ""}${e.note ? ` · ${esc(e.note)}` : ""}</td></tr>`;
}

export function renderCell(view, nowMs, opts = {}) {
  const name = view?.name || "";
  const a = view?.anatomy;
  const s = view?.summary;
  const promptChars = opts.promptChars ?? 600;
  const head = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>stem-cell · ${esc(name || "клетка")}</title>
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
.kv{display:grid;grid-template-columns:150px 1fr;gap:4px 12px}.kv div:nth-child(odd){color:var(--muted)}
.ex{padding:1px 7px;border-radius:10px;font-size:12px;border:1px solid var(--border)}.ex-ai{color:#d2a8ff;border-color:#d2a8ff}.ex-code{color:var(--ok);border-color:var(--ok)}.ex-observe{color:var(--accent);border-color:var(--accent)}
details.prompt{margin-top:6px}details.prompt summary{cursor:pointer;color:var(--muted);font-size:12px}details.prompt pre{white-space:pre-wrap;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:10px;font-size:12px;max-height:480px;overflow:auto}
pre.cfg{white-space:pre-wrap;margin:0;font-size:12px}
.pill{display:inline-block;padding:1px 8px;border-radius:10px;font-size:12px;border:1px solid var(--border);margin-right:6px}
</style></head><body>`;
  const nav = `<a class="nav" href="/cell/dashboard/">← обзор</a><a class="nav" href="/cell/human-inbox/">✋ входящие</a>`;

  if (!name) return `${head}<h1>клетка ${nav}</h1><div class="card muted">какая клетка? — откройте страницу как <code>?cell=&lt;имя&gt;</code>, или перейдите по строке из обзора</div></body></html>`;
  if (!view.found) return `${head}<h1>${esc(name)} ${nav}</h1><div class="card muted">такой клетки нет ни в реестре, ни в журнале этой установки</div></body></html>`;

  const who = a
    ? `<div class="kv">
<div>домен</div><div>${esc(a.domain)}${a.version ? ` · v${esc(a.version)}` : ""}</div>
${a.workflow ? `<div>цепочка</div><div>${esc(a.workflow)}</div>` : ""}
<div>в этой установке</div><div>${a.enabled ? '<span class="okc">включена</span>' : '<span class="warnc">выключена</span>'}</div>
<div>берёт</div><div>${list(a.consumes)}</div>
<div>отдаёт</div><div>${list(a.produces)}</div>
<div>эффекты</div><div>${a.effects.length ? list(a.effects) : '<span class="muted">никаких — ничего не покидает машину</span>'}</div>
<div>нужно от среды</div><div>${list(a.needs)}</div>
${a.budget ? `<div>бюджет</div><div>до ${money(a.budget.maxUsdPerRun)} за прогон</div>` : ""}
${a.health ? `<div>готовность</div><div>${[a.health.env ? `env ${list(a.health.env)}` : "", a.health.config ? `config ${list(a.health.config)}` : "", a.health.paths ? `paths ${list(a.health.paths)}` : "", a.health.commands ? `commands ${list(a.health.commands)}` : ""].filter(Boolean).join("<br>")}</div>` : ""}
${a.serve ? `<div>страницы</div><div>${a.serve.map((r) => `<code>${esc(r.kind)} ${esc(r.path)}</code>`).join(" ")}</div>` : ""}
</div>`
    : `<div class="muted">манифест недоступен этой установке — показаны только события журнала</div>`;

  const counters = s
    ? `<div class="card"><span class="pill">очередь ${s.backlog}</span><span class="pill ${s.dead ? "badc" : ""}">мёртвых ${s.dead}</span><span class="pill ${s.waitingForAPerson ? "warnc" : ""}">ждёт человека ${s.waitingForAPerson}</span>${s.maxRunsPerHour ? `<span class="pill">${s.runsLastHour}/${s.maxRunsPerHour} прогонов в час</span>` : ""}<span class="pill">последнее событие ${esc(ago(nowMs, s.lastEventTs))}</span></div>`
    : "";

  const steps = a
    ? `<div class="card"><table><thead><tr><th>шаг</th><th>кто делает</th><th>чем · когда · что остаётся</th></tr></thead><tbody>${a.steps.map((st) => stepRow(st, promptChars, view.learning?.find((x) => x.step === st.name))).join("")}</tbody></table>
<div class="muted" style="margin-top:8px">файлы в <code>steps/</code>: ${a.files.length ? a.files.map((f) => `<code>${esc(f)}</code>`).join(" ") : "нет — клетка целиком из объявлений"}</div></div>`
    : "";

  const config = a
    ? `<div class="card"><pre class="cfg">${esc(JSON.stringify(a.config, null, 2))}</pre><div class="muted" style="margin-top:8px">слои: ${["organism", "cell", "localOrganism", "localCell"].map((k) => `<span class="pill ${a.layers[k] ? "okc" : "muted"}">${k}</span>`).join("")} · значения под ключами, похожими на секрет, скрыты</div></div>`
    : "";

  const corrections = a?.corrections?.length
    ? `<h2>что сказал владелец</h2><div class="card"><ul>${a.corrections.map((c) => `<li>${esc(c)}</li>`).join("")}</ul><div class="muted">модель читает это перед каждым ответом · изменить: <code>stem-cell correct ${esc(name)}</code></div></div>`
    : "";

  const measured = a?.measured?.length
    ? `<h2>замер на разных моделях</h2>${a.measured.map((t) => measuredTable(t, nowMs)).join("")}<div class="muted">повторить: <code>stem-cell measure ${esc(name)}/&lt;шаг&gt;</code> · выбрать: <code>stem-cell models use &lt;модель&gt; --for ${esc(name)}</code></div>`
    : "";

  const runs = (view.runs ?? []).slice(0, opts.recentRuns ?? 30);
  const runsTable = runs.length
    ? `<div class="card"><table><thead><tr><th>когда</th><th>исход</th><th>задача · шаги</th><th>файлов</th><th>цена</th><th>время</th></tr></thead><tbody>${runs.map((r) => runRow(r, nowMs)).join("")}</tbody></table></div>`
    : `<div class="card muted">записей о прогонах в этой установке пока нет</div>`;

  const events = view.recent ?? [];
  const eventsTable = events.length
    ? `<div class="card"><table><thead><tr><th>когда</th><th>шаг</th><th>кто</th><th>статус</th><th></th></tr></thead><tbody>${[...events].reverse().map((e) => eventRow(e, nowMs)).join("")}</tbody></table></div>`
    : `<div class="card muted">журнал по этой клетке пуст</div>`;

  const stability = (view.stability ?? []).filter((x) => x.measured !== undefined);
  const stab = stability.length ? `<div class="muted" style="margin:-4px 0 10px">стабильность по шагам: ${stability.map((x) => `<code>${esc(x.step)} ${Math.round(x.measured * 100)}%</code>`).join(" ")}</div>` : "";

  const waiting = (view.waiting ?? []).length
    ? `<h2>ждёт человека</h2><div class="card"><ul>${view.waiting.map((w) => `<li><code>${esc(w.runId ?? "")}</code> ${esc(w.note ?? w.reason ?? "")} <span class="muted">${esc(ago(nowMs, w.ts))}</span></li>`).join("")}</ul></div>`
    : "";

  return `${head}
<h1>🧬 ${esc(name)} ${nav}</h1>
${counters}
<h2>кто это</h2><div class="card">${who}</div>
${a ? `<h2>из чего состоит</h2>${steps}${corrections}${measured}<h2>как настроена</h2>${config}` : ""}
<h2>прогоны</h2>${runsTable}
<h2>журнал</h2>${stab}${eventsTable}
${waiting}
</body></html>`;
}

export default async (ctx) => {
  const view = ctx.state.look;
  const html = renderCell(view, Date.now(), { promptChars: ctx.config?.promptChars, recentRuns: ctx.config?.recentRuns });
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "cell.html");
  writeFileSync(page, html);
  return { output: { cell: view?.name ?? "", found: !!view?.found, steps: view?.anatomy?.steps?.length ?? 0, runs: view?.runs?.length ?? 0 }, evidence: [page] };
};
