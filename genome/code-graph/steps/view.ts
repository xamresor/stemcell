// The PURE half: GraphState → one self-contained landing page. The cartographer's console:
// an overview of the map (nodes/edges/domains/types/relations) + a query panel (explain / path /
// affected / query, run live against graphify) + a link to the full interactive map. HONESTY:
// read-only; every value reaches the DOM via textContent (never innerHTML); the query panel
// only reads (graphify has no write path).
import type { GraphState } from "./gather.js";

export interface ViewUrls {
  dashboardUrl?: string;
  /** where questions go since the cut of 2026-08-02 — the other half of the cartographer */
  queryUrl?: string;
}

const embed = (s: unknown): string =>
  JSON.stringify(s).replace(/<\/(script)/gi, "<\\/$1");

const REL_COLOR: Record<string, string> = {
  calls: "#58a6ff",
  contains: "#8b949e",
  http_request: "#f85149",
  eloquent: "#a371f7",
  fk: "#e3934b",
  sql: "#3fb9a0",
  defines_table: "#3fb950",
  imports: "#79c0ff",
  uses: "#d29922",
};

export function renderGraph(state: GraphState, urls: ViewUrls = {}): string {
  const dash = urls.dashboardUrl ?? "/cell/dashboard/";
  const queryUrl = urls.queryUrl ?? "/cell/code-graph-query/";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · code-graph</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--panel2:#1c2230;--line:#30363d;--fg:#e6edf3;--muted:#8b949e;--accent:#58a6ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:5}
header .brand{font-weight:600;font-size:15px}header .brand small{color:var(--muted);font-weight:400}
nav a{margin-left:14px;color:var(--muted);font-size:12px}
.kpis{display:flex;gap:10px;flex-wrap:wrap;padding:14px 18px}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 14px;min-width:96px}
.kpi b{font-size:20px;display:block}.kpi span{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
main{padding:8px 18px 24px;display:grid;grid-template-columns:1fr 1fr;gap:16px;align-items:start}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px}
.card h3{margin:0 0 10px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.bar{display:flex;align-items:center;gap:8px;margin:3px 0;font-size:12px}
.bar .lbl{width:130px;color:var(--fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar .track{flex:1;height:9px;background:var(--panel2);border-radius:5px;overflow:hidden}
.bar .fill{height:100%;background:var(--accent)}
.bar .n{width:44px;text-align:right;color:var(--muted)}
.q{grid-column:1 / -1;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:14px}
.q .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.q select,.q input,.q button{background:var(--panel2);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:7px 10px;font-size:13px}
.q input{flex:1;min-width:160px}
.q button{background:var(--accent);color:#0d1117;border:0;font-weight:600;cursor:pointer}
.q .hint{color:var(--muted);font-size:11px;margin:6px 0 0}
pre{background:#0a0d12;border:1px solid var(--line);border-radius:6px;padding:12px;overflow:auto;max-height:440px;font-size:12px;white-space:pre-wrap;word-break:break-word;margin-top:10px}
.legend{display:flex;flex-wrap:wrap;gap:10px}.legend span{font-size:11px;color:var(--muted);display:flex;align-items:center;gap:5px}
.dot{width:10px;height:10px;border-radius:2px;display:inline-block}
.mapbtn{display:inline-block;margin-left:10px;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:6px 12px;color:var(--fg);font-size:12px}
footer{color:var(--muted);font-size:11px;padding:10px 18px;border-top:1px solid var(--line)}
</style></head><body>
<header>
  <div class="brand">🗺 code-graph <small id="gen"></small></div>
  <nav><a href="${dash}">← organism</a><a href="viz/kb-graph.html" target="_blank" class="mapbtn">🗺 открыть карту</a></nav>
</header>
<div class="kpis" id="kpis"></div>
<main id="main"></main>
<footer>read-only проекция графа кода (graphify) · запросы только читают · карта — kb-graph.html из knowledge-index</footer>
<script>
"use strict";
const S = ${embed(state)};
const QUERY_URL = ${embed(queryUrl)};
const REL = ${embed(REL_COLOR)};
const $ = (t,props,kids)=>{const e=document.createElement(t);if(props)for(const k in props){if(k==="class")e.className=props[k];else if(k==="text")e.textContent=props[k];else if(k==="onclick")e.onclick=props[k];else e.setAttribute(k,props[k]);}if(kids)for(const c of kids)e&&c&&e.appendChild(typeof c==="string"?document.createTextNode(c):c);return e;};
document.getElementById("gen").textContent = S.builtAtCommit ? "· "+S.builtAtCommit.slice(0,8) : "";

const kroot=document.getElementById("kpis");
[["nodeCount","узлы"],["edgeCount","рёбра"],["types","типы",S.types.length],["domains","домены",S.domains.length]].forEach(([k,l,n])=>{
  const v = n!==undefined ? n : S[k];
  kroot.appendChild($("div",{class:"kpi"},[$("b",{text:String(v)}),$("span",{text:l})]));
});

const main=document.getElementById("main");
function barCard(title,counts,color){
  const max=Math.max(1,...counts.map(c=>c.count));
  const rows=counts.map(c=>$("div",{class:"bar"},[
    $("span",{class:"lbl",text:c.key}),
    $("span",{class:"track"},[$("span",{class:"fill",style:"width:"+(c.count/max*100)+"%"+(color?";background:"+(REL[c.key]||color):"")})]),
    $("span",{class:"n",text:String(c.count)}),
  ]));
  return $("div",{class:"card"},[$("h3",{text:title}),...rows]);
}
// query panel first (the "find the parts" tool)
const qk=$("select",null,[["explain","explain — узел и соседи"],["path","path — путь A→B"],["affected","affected — обратный импакт"],["query","query — свободный вопрос"]].map(([v,l])=>$("option",{value:v,text:l})));
const qa=$("input",{placeholder:"символ (например GatherOptions, EventLog, runSteps)"});
const qb=$("input",{placeholder:"второй символ (для path)",style:"display:none"});
const out=$("pre",{text:"результат появится здесь"});
qk.onchange=()=>{qb.style.display=qk.value==="path"?"":"none";};
// The answer comes from the OTHER cell now (the cut of 2026-08-02): this page is the slow half, and it
// must not re-parse a 6 MB graph to serve a question that never needed the overview. One door, so the
// address is the ordinary /cell/<name>/ one and this page carries no host and no port.
async function run(){
  out.textContent="запрос…";
  const p=new URLSearchParams({kind:qk.value,a:qa.value,b:qb.value});
  try{const r=await fetch(QUERY_URL+"answer.txt?"+p);const t=await r.text();out.textContent=t||"(пусто)";}
  catch(e){out.textContent="ошибка: "+e;}
}
const qbtn=$("button",{text:"найти",onclick:run});
qa.addEventListener("keydown",e=>{if(e.key==="Enter")run();});
main.appendChild($("div",{class:"q"},[
  $("h3",{text:"НАЙТИ ЧАСТЬ СИСТЕМЫ",style:"margin:0 0 10px;font-size:11px;letter-spacing:.05em;color:var(--muted)"}),
  $("div",{class:"row"},[qk,qa,qb,qbtn]),
  $("div",{class:"hint"},[document.createTextNode("explain/path/affected берут точный символ; query — свободный вопрос по графу. Всё только читает. "),$("a",{href:QUERY_URL,text:"отдельная страница вопроса →"})]),
  out,
]));
// overview cards
main.appendChild(barCard("Типы узлов", S.types));
main.appendChild(barCard("Домены (топ)", S.domains));
main.appendChild(barCard("Модули", S.modules));
main.appendChild(barCard("Связи (relation)", S.relations, "#58a6ff"));
// confidence legend + relation legend
const relLegend=$("div",{class:"legend"}, Object.keys(REL).map(k=>$("span",null,[$("span",{class:"dot",style:"background:"+REL[k]}),k])));
main.appendChild($("div",{class:"card"},[$("h3",{text:"Достоверность рёбер"}),
  ...S.confidence.map(c=>$("div",{class:"bar"},[$("span",{class:"lbl",text:c.key}),$("span",{class:"track"},[$("span",{class:"fill",style:"width:"+(c.count/Math.max(1,S.edgeCount)*100)+"%"})]),$("span",{class:"n",text:String(c.count)})])),
  $("h3",{text:"Цвета связей на карте",style:"margin-top:12px"}), relLegend,
]));
</script></body></html>`;
}
