// step "draw" — the answer, as a page and as plain text.
//
// Both files every run, and empty when nothing was asked: a render route serves what THIS run produced,
// and a leftover answer.txt would reply to this request with the previous person's question.
//
// HONESTY: every value reaches the DOM through textContent. An answer from graphify contains symbol
// names out of somebody's codebase, which is untrusted data and never markup (invariant 10).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { Answer } from "./ask.js";

const embed = (s: unknown): string => JSON.stringify(s).replace(/<\/(script)/gi, "\\u003c/$1");

export function renderAnswer(a: Answer, mapUrl = "/cell/code-graph/"): string {
  const asked = a.idle ? "" : `${a.kind} ${a.a}${a.b ? ` → ${a.b}` : ""}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · вопрос к графу</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--line:#30363d;--fg:#e6edf3;--muted:#8b949e;--accent:#58a6ff;--bad:#f85149}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel)}
.wrap{padding:16px 18px}
form{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
select,input{background:#0d1117;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 9px;font:inherit}
input{min-width:200px}
button{background:var(--accent);color:#04121f;border:0;border-radius:6px;padding:6px 14px;font:inherit;font-weight:600;cursor:pointer}
pre{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-word;margin:0;min-height:80px}
.asked{color:var(--muted);font-size:12px;margin-bottom:6px}
.bad{color:var(--bad)}
.hint{color:var(--muted);font-size:12px;margin-top:10px}
</style></head><body>
<header><div><b>вопрос к графу</b> <span style="color:var(--muted)">· только читает</span></div>
<nav><a href="${mapUrl}">← карта</a></nav></header>
<div class="wrap">
<form id="f">
  <select id="k">
    <option value="explain">explain — узел и соседи</option>
    <option value="path">path — путь A→B</option>
    <option value="affected">affected — обратный импакт</option>
    <option value="query">query — свободный вопрос</option>
  </select>
  <input id="a" placeholder="символ / вопрос" autocomplete="off">
  <input id="b" placeholder="второй символ (для path)" autocomplete="off">
  <button type="submit">спросить</button>
</form>
<div class="asked" id="asked"></div>
<pre id="out"></pre>
<div class="hint">explain / path / affected берут точный символ; query — свободный вопрос по графу. Всё только читает.</div>
</div>
<script>
const A=${embed(a)}, ASKED=${embed(asked)};
document.getElementById("out").textContent = A.idle ? "задайте вопрос" : (A.answer || "(пусто)");
const asked=document.getElementById("asked");
asked.textContent = ASKED;
if(!A.ok) asked.className = "asked bad";
const p=new URLSearchParams(location.search);
for(const id of ["k","a","b"]) { const v=p.get(id==="k"?"kind":id); if(v) document.getElementById(id).value=v; }
document.getElementById("f").addEventListener("submit",(e)=>{
  e.preventDefault();
  const q=new URLSearchParams({kind:document.getElementById("k").value,a:document.getElementById("a").value,b:document.getElementById("b").value});
  location.search="?"+q;
});
</script></body></html>`;
}

export default async function draw(ctx: StepContext): Promise<StepResult> {
  const a = ctx.state.ask as Answer;
  mkdirSync(ctx.paths.cellOut, { recursive: true });
  const page = join(ctx.paths.cellOut, "answer.html");
  const text = join(ctx.paths.cellOut, "answer.txt");
  writeFileSync(page, renderAnswer(a));
  writeFileSync(text, a.idle ? "" : a.answer);
  return { output: { asked: a.kind ?? null, ok: a.ok, idle: a.idle }, evidence: [page, text] };
}
