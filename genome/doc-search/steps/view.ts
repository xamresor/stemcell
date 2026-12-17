// The PURE half: DocState → one self-contained search console. A search box (fast BM25 /
// smart hybrid) over the qmd "kb" collection, a ranked results list, and a reader panel that
// pulls the full doc. HONESTY: read-only; every value reaches the DOM via textContent, never
// innerHTML — a doc's title/snippet is territory data, never markup.
import type { DocState } from "./gather.js";

export interface ViewUrls {
  dashboardUrl?: string;
  codeGraphUrl?: string;
}

const embed = (s: unknown): string => JSON.stringify(s).replace(/<\/(script)/gi, "<\\/$1");

export function renderDocs(state: DocState, urls: ViewUrls = {}): string {
  const dash = urls.dashboardUrl ?? "/cell/dashboard/";
  const cg = urls.codeGraphUrl ?? "/cell/code-graph/";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · doc-search</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--panel2:#1c2230;--line:#30363d;--fg:#e6edf3;--muted:#8b949e;--accent:#58a6ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:5}
header .brand{font-weight:600;font-size:15px}header .brand small{color:var(--muted);font-weight:400}
nav a{margin-left:14px;color:var(--muted);font-size:12px}
.searchbar{display:flex;gap:8px;align-items:center;padding:16px 18px;flex-wrap:wrap}
.searchbar input{flex:1;min-width:220px;background:var(--panel2);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:10px 14px;font-size:14px}
.searchbar select,.searchbar button{background:var(--panel2);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font-size:13px}
.searchbar button{background:var(--accent);color:#0d1117;border:0;font-weight:600;cursor:pointer}
main{display:grid;grid-template-columns:minmax(340px,1fr) 1.2fr;gap:16px;padding:0 18px 24px;align-items:start}
.col h3{margin:4px 0 8px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.hit{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin-bottom:8px;cursor:pointer}
.hit:hover{border-color:var(--accent)}
.hit .t{font-weight:600}.hit .p{color:var(--muted);font-size:11px;margin:2px 0}
.hit .sn{color:#adbac7;font-size:12px;white-space:pre-wrap;max-height:74px;overflow:hidden;margin-top:4px}
.score{float:right;color:var(--muted);font-size:11px}
pre{background:#0a0d12;border:1px solid var(--line);border-radius:8px;padding:14px;overflow:auto;max-height:78vh;font-size:12.5px;white-space:pre-wrap;word-break:break-word;line-height:1.55}
.muted{color:var(--muted)}
footer{color:var(--muted);font-size:11px;padding:10px 18px;border-top:1px solid var(--line)}
</style></head><body>
<header>
  <div class="brand">📚 doc-search <small id="gen"></small></div>
  <nav><a href="${dash}">← organism</a><a href="${cg}">🗺 code-graph</a></nav>
</header>
<div class="searchbar">
  <input id="q" placeholder="спросить документацию: «как объявляется эффект», «что такое кристаллизация», «cell anatomy»…" autofocus>
  <select id="mode"><option value="fast">fast (BM25)</option><option value="smart">smart (hybrid+rerank)</option></select>
  <button id="go">искать</button>
</div>
<main>
  <div class="col"><h3 id="rhead">Результаты</h3><div id="results"><p class="muted">введите запрос — поиск по коллекции «${"kb"}»</p></div></div>
  <div class="col"><h3 id="dhead">Документ</h3><pre id="doc" class="muted">выберите результат, чтобы прочитать целиком</pre></div>
</main>
<footer>read-only поиск по документации (qmd, on-device) · fast=BM25 мгновенно, smart=гибрид с реранком · «сначала найди по смыслу, потом читай целиком»</footer>
<script>
"use strict";
const S = ${embed(state)};
const $ = (t,props,kids)=>{const e=document.createElement(t);if(props)for(const k in props){if(k==="class")e.className=props[k];else if(k==="text")e.textContent=props[k];else if(k==="onclick")e.onclick=props[k];else e.setAttribute(k,props[k]);}if(kids)for(const c of kids)e&&c&&e.appendChild(typeof c==="string"?document.createTextNode(c):c);return e;};
document.getElementById("gen").textContent = S.exists ? ("· "+(S.files??"?")+" docs"+(S.updated?" · "+S.updated:"")) : "· коллекция не собрана";

const qi=document.getElementById("q"),modeSel=document.getElementById("mode"),results=document.getElementById("results"),doc=document.getElementById("doc"),rhead=document.getElementById("rhead");
async function go(){
  const q=qi.value.trim(); if(!q)return;
  results.textContent=""; results.appendChild($("p",{class:"muted",text:"поиск…"}));
  try{
    const r=await fetch("search?q="+encodeURIComponent(q)+"&mode="+modeSel.value);
    const j=await r.json();
    results.textContent="";
    rhead.textContent="Результаты ("+(j.hits?j.hits.length:0)+")";
    if(!j.ok){results.appendChild($("p",{class:"muted",text:"ошибка: "+(j.raw||"поиск не удался")}));return;}
    if(!j.hits.length){results.appendChild($("p",{class:"muted",text:"ничего не найдено"}));return;}
    for(const h of j.hits){
      const card=$("div",{class:"hit",onclick:()=>open(h.file)},[
        $("span",{class:"score",text:h.score!=null?Math.round(h.score*100)+"%":""}),
        $("div",{class:"t",text:h.title||h.file}),
        $("div",{class:"p",text:h.file}),
        h.snippet?$("div",{class:"sn",text:h.snippet}):"",
      ].filter(Boolean));
      results.appendChild(card);
    }
  }catch(e){results.textContent="";results.appendChild($("p",{class:"muted",text:"ошибка: "+e}));}
}
async function open(file){
  doc.className=""; doc.textContent="загрузка…";
  try{const r=await fetch("get?file="+encodeURIComponent(file));const t=await r.text();doc.textContent=t||"(пусто)";}
  catch(e){doc.textContent="ошибка: "+e;}
}
document.getElementById("go").onclick=go;
qi.addEventListener("keydown",e=>{if(e.key==="Enter")go();});
const qp=new URLSearchParams(location.search); const q0=qp.get("q"); const m0=qp.get("mode"); // shareable search link ?q=…&mode=…
if(m0==="smart"||m0==="fast")modeSel.value=m0;
if(q0){qi.value=q0;go();}
</script></body></html>`;
}
