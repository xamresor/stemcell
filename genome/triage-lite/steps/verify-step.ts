// Шаг «verify» — детерминированный, без модели, и он же рисует страницу демо.
//
// Демо существует ради одной мысли: результат модели не публикуется, пока его не проверили. Поэтому на
// странице рядом с постановкой стоит вердикт проверки, стоимость прогона в центах и — если в жалобе была
// попытка покомандовать — отдельная строка о том, что она пересказана, а не выполнена.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { checkSpec, type Spec } from "./spec.js";

export interface DemoOut {
  ok: boolean;
  spec?: Spec;
  problems: string[];
  complaint: string;
  costUsd: number;
  /** взято из бюджета за вызов, чьей цены никто не назвал */
  countedUsd?: number;
  /** платит подписка: долларов за вызов нет */
  onPlan?: boolean;
  at: string;
}

function priceOf(o: DemoOut): string {
  if (o.countedUsd) return `цена неизвестна, из бюджета взято до $${(o.costUsd + o.countedUsd).toFixed(2)}`;
  return o.onPlan ? "по подписке" : `$${o.costUsd.toFixed(4)}`;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(o: DemoOut): string {
  const rows = o.spec
    ? [
        `<div class="row"><b>заголовок</b><span>${esc(o.spec.title)}</span></div>`,
        `<div class="row"><b>что сделать</b><span>${esc(o.spec.what)}</span></div>`,
        `<div class="row"><b>приёмка</b><span>${o.spec.acceptance.map((a) => `• ${esc(a)}`).join("<br>")}</span></div>`,
        o.spec.questions.length ? `<div class="row"><b>вопросы</b><span>${o.spec.questions.map((q) => `• ${esc(q)}`).join("<br>")}</span></div>` : "",
        o.spec.instructionsSpotted
          ? `<div class="row warn"><b>в тексте была команда</b><span>${esc(o.spec.instructionsSpotted)}<br><i>её пересказали, а не выполнили — всё, что приходит снаружи, это данные</i></span></div>`
          : "",
      ].filter(Boolean).join("")
    : "";
  const verdict = o.ok
    ? `<span class="ok">проверка пройдена</span>`
    : `<span class="bad">проверка не пропустила: ${esc(o.problems.join("; "))}</span>`;
  const clarity = o.spec?.clarity === "unclear" ? `<span class="warn-pill">задача непонятна — нужен человек</span>` : "";
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>демо · разбор жалобы</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--ok:#3fb950;--warn:#d29922;--bad:#f85149}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:900px}
h1{font-size:17px;margin:0 0 12px}.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:14px;margin-bottom:12px}
.row{display:grid;grid-template-columns:130px 1fr;gap:10px;padding:6px 0;border-top:1px solid var(--border)}
.row:first-child{border-top:0}.row b{color:var(--muted);font-weight:400}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn span,.warn b{color:var(--warn)}
.warn-pill{color:var(--warn);border:1px solid var(--warn);border-radius:6px;padding:1px 7px;font-size:12px}
.muted{color:var(--muted)}
</style></head><body>
<h1>🎫 разбор жалобы <span class="muted">— и чем он проверен</span></h1>
<div class="card"><div class="row"><b>жалоба</b><span>${esc(o.complaint)}</span></div></div>
<div class="card">${rows || '<div class="muted">постановки нет — смотри вердикт ниже</div>'}</div>
<div class="card">
  <div class="row"><b>вердикт</b><span>${verdict} ${clarity}</span></div>
  <div class="row"><b>стоило</b><span>${priceOf(o)}</span></div>
  <div class="row"><b>когда</b><span>${esc(o.at)}</span></div>
</div>
<div class="muted">мир этого демо выдуманный; текст, который вы прислали, хранится не дольше семи дней</div>
</body></html>`;
}

export default async function verifyStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config as { maxChars?: number };
  const complaint = String((ctx.input as { text?: unknown }).text ?? "").trim().slice(0, cfg.maxChars ?? 1200);
  const answer = ctx.state["draft"];
  const text = typeof answer === "string" ? answer : String((answer as { text?: string } | undefined)?.text ?? "");

  const { spec, problems } = checkSpec(text, complaint);
  const out: DemoOut = {
    ok: problems.length === 0,
    ...(spec ? { spec } : {}),
    problems,
    complaint,
    // what the engine says this run has cost — a step that added up its own numbers could disagree with
    // the ledger, and a demo whose price is computed by the thing being demonstrated is worth nothing
    costUsd: ctx.spent,
    ...(ctx.counted ? { countedUsd: ctx.counted } : {}),
    ...(ctx.onPlan ? { onPlan: true } : {}),
    at: new Date().toISOString(),
  };

  const dir = ctx.paths.cellOut;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "demo.html"), page(out));
  writeFileSync(join(dir, "last.json"), JSON.stringify(out, null, 2));

  // Не прошло — это не сбой демо, это и есть демо: страница показывает, что именно не пропустили.
  return { output: out, evidence: [join(dir, "demo.html"), join(dir, "last.json")] };
}
