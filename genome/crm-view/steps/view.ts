// The PURE half: CrmState → one self-contained HTML file. No framework, no build step, no
// external requests. HONESTY: read-only projection — every data value reaches the DOM via
// textContent (never innerHTML), so a candidate's name/notes can never become markup. The page
// renders ONLY what the store holds; there is no "add"/"edit" — edits (later) go back through
// the bus like a Telegram message, never a direct write from here.
// The shape arrives on the wire from crm-gather since the cut of 2026-08-02. `import type` only:
// nothing is emitted, so no code crosses a genome boundary (invariant 2).
import type { CrmState } from "../../../contracts/crm.js";

export interface ViewUrls {
  dashboardUrl?: string;
  officeUrl?: string;
  inboxUrl?: string;
}

// embed state safely: only </script> and U+2028/2029 need escaping inside a script element
const LS = new RegExp(String.fromCharCode(0x2028), "g");
const PS = new RegExp(String.fromCharCode(0x2029), "g");
const embed = (s: unknown): string =>
  JSON.stringify(s).replace(/<\/(script)/gi, "<\\/$1").replace(LS, "\\u2028").replace(PS, "\\u2029");

export function renderCrm(state: CrmState, urls: ViewUrls = {}): string {
  const dash = urls.dashboardUrl ?? "/cell/dashboard/";
  // No default: the office is a показ, not a tool, and is hidden everywhere until a deployment names it (2026-09-10).
  const office = urls.officeUrl;
  const inbox = urls.inboxUrl ?? "/cell/human-inbox/";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · картотека</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--panel2:#1c2230;--line:#30363d;--fg:#e6edf3;--muted:#8b949e;--accent:#58a6ff;
--ok:#3fb950;--warn:#d29922;--bad:#f85149;--gold:#e3b341;--silver:#adbac7;--bronze:#c9834e}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel);position:sticky;top:0;z-index:5}
header .brand{font-weight:600;font-size:15px}header .brand small{color:var(--muted);font-weight:400}
nav a{margin-left:14px;color:var(--muted);font-size:12px}
.kpis{display:flex;gap:10px;flex-wrap:wrap;padding:14px 18px}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 14px;min-width:96px}
.kpi b{font-size:20px;display:block}.kpi span{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
.kpi.warn b{color:var(--warn)}.kpi.bad b{color:var(--bad)}
.tabs{display:flex;gap:4px;padding:0 18px;border-bottom:1px solid var(--line)}
.tabs button{background:none;border:0;border-bottom:2px solid transparent;color:var(--muted);padding:10px 14px;cursor:pointer;font-size:13px}
.tabs button.on{color:var(--fg);border-color:var(--accent)}
main{padding:16px 18px}
table{border-collapse:collapse;width:100%;font-size:12.5px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;letter-spacing:.03em;cursor:pointer;user-select:none}
tbody tr{cursor:pointer}tbody tr:hover{background:var(--panel)}
.pill{display:inline-block;padding:1px 8px;border-radius:20px;font-size:11px;font-weight:500}
.tier-Gold{color:#1a1200;background:var(--gold)}.tier-Silver{color:#0d1117;background:var(--silver)}.tier-Bronze{color:#1a0d00;background:var(--bronze)}
.badge{font-size:10.5px;padding:1px 6px;border-radius:5px;margin-left:6px}
.badge.overdue{color:#fff;background:var(--bad)}.badge.cold{color:#0d1117;background:#79c0ff}.badge.dnc{color:#fff;background:#6e40c9}
.stagecol{font-weight:500}
.board{display:flex;gap:12px;overflow-x:auto;padding-bottom:8px}
.col{flex:0 0 190px;background:var(--panel);border:1px solid var(--line);border-radius:8px;min-height:60px}
.col h4{margin:0;padding:8px 10px;font-size:12px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between}
.col h4 span{color:var(--muted);font-weight:400}
.card{margin:8px;padding:8px;background:var(--panel2);border:1px solid var(--line);border-radius:6px;cursor:pointer}
.card:hover{border-color:var(--accent)}.card .nm{font-weight:500}.card .sub{color:var(--muted);font-size:11px}
.muted{color:var(--muted)}.right{text-align:right}
.due-over{color:var(--bad)}.due-today{color:var(--warn)}.due-up{color:var(--muted)}
/* drawer */
#scrim{position:fixed;inset:0;background:rgba(0,0,0,.5);display:none;z-index:20}
#drawer{position:fixed;top:0;right:0;height:100%;width:min(460px,94vw);background:var(--panel);border-left:1px solid var(--line);transform:translateX(100%);transition:transform .18s;z-index:21;overflow-y:auto}
#drawer.open{transform:none}#scrim.open{display:block}
#drawer .dh{padding:14px 16px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--panel)}
#drawer .dh h2{margin:0 0 2px;font-size:17px}#drawer .dh .role{color:var(--muted);font-size:12px}
#drawer section{padding:12px 16px;border-bottom:1px solid var(--line)}
#drawer h3{margin:0 0 8px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}
.kv{display:grid;grid-template-columns:120px 1fr;gap:2px 10px;font-size:12px}.kv div:nth-child(odd){color:var(--muted)}
.tl{list-style:none;margin:0;padding:0}.tl li{padding:6px 0;border-bottom:1px dashed var(--line);font-size:12px}
.tl .t{color:var(--muted);font-size:11px}
.close{float:right;cursor:pointer;color:var(--muted);font-size:18px;line-height:1}
.gdpr-warn{color:var(--warn)}
footer{color:var(--muted);font-size:11px;padding:10px 18px;border-top:1px solid var(--line)}
</style></head><body>
<header>
  <div class="brand">📇 Картотека <small id="gen"></small></div>
  <nav><a href="${dash}">← organism</a>${office ? `<a href="${office}">🏢 office</a>` : ""}<a href="${inbox}">🖐 human-inbox</a></nav>
</header>
<div class="kpis" id="kpis"></div>
<div class="tabs" id="tabs"></div>
<main id="main"></main>
<footer>read-only проекция картотеки · правки идут через бота (Telegram), не отсюда · данные живут на этом сервере</footer>
<div id="scrim"></div>
<div id="drawer"><div id="dcontent"></div></div>
<script>
"use strict";
const S = ${embed(state)};
// THE WORDS ARE THE DEPLOYMENT'S (2026-09-09). A recruiter reads "мандаты"; a consultant reads "opportunities".
// Defaults below are the recruiter's; \`vocabulary.labels\` from crm-gather's config overrides any of them.
const L = Object.assign({
  title:"Картотека", people:"контакты", assignments:"мандаты", active:"в игре", placed:"placed", followups:"follow-ups", cold:"остыли", retention:"GDPR",
  tabTable:"Таблица", tabBoard:"Доска", tabFollowups:"Follow-ups", tabRetention:"GDPR / retention",
  person:"Человек", title_:"Должность", assignment:"Мандат", client:"Клиент", stage:"Стадия", tier:"Tier", nextAction:"Next action", activity:"Активность",
  noFollowups:"нет открытых follow-up", overdue:"просрочено", today:"сегодня", inDays:"через", when:"Когда", date:"Дата", type:"Тип", what:"Что", context:"Контекст",
  noRetention:"нет записей у порога retention", retentionNote:"retention = вычисляемая дата удаления; здесь — записи в горизонте или помеченные на review. Удаление/подавление — операция с одним subject_id.",
  outcome:"Исход", lastContact:"Посл. контакт", deleteAfter:"Delete after", daysLeft:"Осталось", flags:"Флаги",
  status:"Статус", relationship:"Отношение", location:"Локация", basis:"Основание", source:"Источник", yes:"да", no:"нет",
  identity:"Идентичность", gdpr:"GDPR", assignmentsOf:"Мандаты (candidacies)", noAssignments:"нет мандатов", history:"История", noActivities:"нет активностей",
  footer:"read-only проекция картотеки · правки идут через бота (Telegram), не отсюда · данные живут на этом сервере",
}, (S.vocabulary && S.vocabulary.labels) || {});
document.querySelector(".brand").firstChild.textContent = "📇 " + L.title + " ";
document.querySelector("footer").textContent = L.footer;
const $ = (t,props,kids)=>{const e=document.createElement(t);if(props)for(const k in props){if(k==="class")e.className=props[k];else if(k==="text")e.textContent=props[k];else if(k==="onclick")e.onclick=props[k];else e.setAttribute(k,props[k]);}if(kids)for(const c of kids)e&&c&&e.appendChild(typeof c==="string"?document.createTextNode(c):c);return e;};
const fmtDate=d=>d?d.slice(0,10):"—";
document.getElementById("gen").textContent = "· "+S.generatedAt.slice(0,10);

// ---- KPIs ----
const K=[["people",L.people],["assignments",L.assignments],["activeCandidacies",L.active],["placed",L.placed],["followupsDue",L.followups,1],["cold",L.cold,1],["retention",L.retention,1]];
const kroot=document.getElementById("kpis");
for(const [key,label,warn] of K){const v=S.counts[key];const cls="kpi"+(warn&&v>0?(key==="retention"?" bad":" warn"):"");kroot.appendChild($("div",{class:cls},[$("b",{text:String(v)}),$("span",{text:label})]));}

// ---- tabs ----
const TABS=[["table",L.tabTable],["board",L.tabBoard],["followups",L.tabFollowups],["retention",L.tabRetention]];
let cur="table"; const troot=document.getElementById("tabs"), main=document.getElementById("main");
const h0=location.hash.slice(1); if(TABS.some(t=>t[0]===h0))cur=h0; // deep-link a tab via #board etc.
for(const [id,label] of TABS){troot.appendChild($("button",{class:id===cur?"on":"",text:label,onclick:()=>{cur=id;location.hash=id;draw();}}));}
function draw(){[...troot.children].forEach((b,i)=>b.className=TABS[i][0]===cur?"on":"");main.textContent="";({table:tableView,board:boardView,followups:followupView,retention:retentionView})[cur]();}

// ---- table ----
let sortKey="stage", sortDir=1;
const STAGE_ORDER=Object.fromEntries(S.stages.map((s,i)=>[s,i]));
function tableView(){
  const cols=[["personName",L.person],["currentTitle",L.title_],["assignmentRef",L.assignment],["clientName",L.client],["stage",L.stage],["tier",L.tier],["nextActionDate",L.nextAction],["lastActivityAt",L.activity]];
  const rows=[...S.candidacies].sort((a,b)=>{
    let x=a[sortKey],y=b[sortKey];
    if(sortKey==="stage"){x=STAGE_ORDER[a.stage]??99;y=STAGE_ORDER[b.stage]??99;}
    return ((x>y)-(x<y))*sortDir;
  });
  const thead=$("tr",null,cols.map(([k,l])=>$("th",{text:l,onclick:()=>{sortDir=sortKey===k?-sortDir:1;sortKey=k;draw();}})));
  const body=rows.map(c=>{
    const flags=[];
    if(c.overdueDays)flags.push($("span",{class:"badge overdue",text:"overdue "+c.overdueDays+"d"}));
    if(c.coldDays)flags.push($("span",{class:"badge cold",text:"cold "+c.coldDays+"d"}));
    const stageCell=$("td",null,[$("span",{class:"stagecol",text:c.disqualified?"✕ "+c.disqualified:c.stage}),...flags]);
    return $("tr",{onclick:()=>openPerson(c.personId)},[
      $("td",{text:c.personName}),$("td",{class:"muted",text:c.currentTitle||"—"}),
      $("td",{text:c.assignmentRef}),$("td",{class:"muted",text:c.clientName}),
      stageCell,
      $("td",null,[c.tier?$("span",{class:"pill tier-"+c.tier,text:c.tier}):document.createTextNode("—")]),
      $("td",{class:c.overdueDays?"due-over":"",text:fmtDate(c.nextActionDate)}),
      $("td",{class:"muted",text:fmtDate(c.lastActivityAt)}),
    ]);
  });
  main.appendChild($("table",null,[$("thead",null,[thead]),$("tbody",null,body)]));
}

// ---- board ----
function boardView(){
  const wrap=$("div",{class:"board"});
  for(const col of S.board){
    const cards=col.items.map(c=>$("div",{class:"card",onclick:()=>openPerson(c.personId)},[
      $("div",{class:"nm"},[c.personName+" ",c.tier?$("span",{class:"pill tier-"+c.tier,text:c.tier}):""].filter(Boolean)),
      $("div",{class:"sub",text:c.assignmentRef+" · "+c.clientName}),
      ...(c.overdueDays?[$("span",{class:"badge overdue",text:"overdue "+c.overdueDays+"d"})]:[]),
      ...(c.coldDays?[$("span",{class:"badge cold",text:"cold "+c.coldDays+"d"})]:[]),
    ]));
    wrap.appendChild($("div",{class:"col"},[$("h4",null,[col.stage,$("span",{text:String(col.items.length)})]),...cards]));
  }
  main.appendChild(wrap);
}

// ---- follow-ups ----
function followupView(){
  if(!S.followups.length){main.appendChild($("p",{class:"muted",text:L.noFollowups}));return;}
  const rows=S.followups.map(f=>{
    const cls=f.overdueDays>0?"due-over":f.overdueDays===0?"due-today":"due-up";
    const when=f.overdueDays>0?L.overdue+" "+f.overdueDays+"d":f.overdueDays===0?L.today:L.inDays+" "+(-f.overdueDays)+"d";
    return $("tr",{onclick:()=>openByParent(f.parentType,f.parentId)},[
      $("td",{class:cls,text:when}),$("td",{text:fmtDate(f.dueDate)}),
      $("td",{class:"muted",text:f.type}),$("td",{text:f.body}),$("td",{class:"muted",text:f.contextName}),
    ]);
  });
  main.appendChild($("table",null,[$("thead",null,[$("tr",null,[L.when,L.date,L.type,L.what,L.context].map(h=>$("th",{text:h})))]),$("tbody",null,rows)]));
}

// ---- retention ----
function retentionView(){
  if(!S.retention.length){main.appendChild($("p",{class:"muted",text:L.noRetention}));return;}
  const rows=S.retention.map(r=>{
    const flags=[];
    if(r.review)flags.push($("span",{class:"badge cold",text:"review"}));
    if(r.doNotContact)flags.push($("span",{class:"badge dnc",text:"do-not-contact"}));
    return $("tr",{onclick:()=>openPerson(r.personId)},[
      $("td",{text:r.personName}),$("td",{class:"muted",text:r.outcome}),
      $("td",{class:"muted",text:fmtDate(r.lastContact)}),$("td",{text:fmtDate(r.deleteAfter)}),
      $("td",{class:r.daysLeft<=30?"due-over":"",text:r.daysLeft+"d"}),$("td",null,flags),
    ]);
  });
  main.appendChild($("p",{class:"muted",text:L.retentionNote}));
  main.appendChild($("table",null,[$("thead",null,[$("tr",null,[L.person,L.outcome,L.lastContact,L.deleteAfter,L.daysLeft,L.flags].map(h=>$("th",{text:h})))]),$("tbody",null,rows)]));
}

// ---- drawer ----
const scrim=document.getElementById("scrim"),drawer=document.getElementById("drawer"),dcontent=document.getElementById("dcontent");
scrim.onclick=closeDrawer;
function closeDrawer(){drawer.classList.remove("open");scrim.classList.remove("open");}
function openByParent(type,id){ if(type==="candidacy"){const c=S.candidacies.find(x=>x.id===id);if(c)return openPerson(c.personId);} if(type==="person")return openPerson(id); }
function openPerson(pid){
  const p=S.people.find(x=>x.id===pid); if(!p)return;
  const company=S.companies.find(c=>c.id===p.current_company_id);
  const cds=S.candidacies.filter(c=>c.personId===pid);
  const acts=S.activities.filter(a=>(a.parent_type==="person"&&a.parent_id===pid)||(a.parent_type==="candidacy"&&cds.some(c=>c.id===a.parent_id))).sort((a,b)=>b.date.localeCompare(a.date));
  dcontent.textContent="";
  const head=$("div",{class:"dh"},[
    $("span",{class:"close",text:"✕",onclick:closeDrawer}),
    $("h2",{text:p.first_name+" "+p.last_name}),
    $("div",{class:"role",text:(p.current_title||"")+(company?" · "+company.name:"")}),
  ]);
  // identity
  const idkv=$("div",{class:"kv"},[
    L.status,$("span",{text:p.status}),
    ...(p.relationship?[L.relationship,$("span",{text:p.relationship})]:[]),
    L.location,$("span",{text:(p.location_city||"")+(p.country?", "+p.country:"")||"—"}),
    "Email",$("span",{text:(p.emails||[]).join(", ")||"—"}),
    "LinkedIn",$("span",{text:p.linkedin_url||"—"}),
    "Rating",$("span",{text:p.rating?"★"+p.rating:"—"}),
  ]);
  // gdpr
  const g=p.gdpr, warn=g.retention_review||g.do_not_contact;
  const gkv=$("div",{class:"kv"+(warn?" gdpr-warn":"")},[
    L.basis,$("span",{text:g.legal_basis}),
    L.source,$("span",{text:g.source_of_data}),
    L.outcome,$("span",{text:g.outcome_status}),
    L.lastContact,$("span",{text:fmtDate(g.last_contact_date)}),
    L.deleteAfter,$("span",{text:fmtDate(g.delete_after)}),
    "Do-not-contact",$("span",{text:g.do_not_contact?(L.yes+" ("+(g.dnc_reason||"")+")"):L.no}),
  ]);
  // candidacies
  const cdlist=cds.length?$("ul",{class:"tl"},cds.map(c=>$("li",null,[
    $("div",null,[c.assignmentRef+" · "+c.roleTitle+" — ",$("b",{text:c.stage})]),
    $("div",{class:"t",text:c.clientName+(c.tier?" · "+c.tier:"")+(c.disqualified?" · ✕ "+c.disqualified:"")}),
  ]))):$("p",{class:"muted",text:L.noAssignments});
  // activities
  const tl=acts.length?$("ul",{class:"tl"},acts.map(a=>$("li",null,[
    $("div",{text:a.body}),
    $("div",{class:"t",text:a.type+" · "+fmtDate(a.date)+(a.follow_up_date?" · follow-up "+fmtDate(a.follow_up_date)+(a.done?" ✓":""):"")}),
  ]))):$("p",{class:"muted",text:L.noActivities});
  dcontent.appendChild(head);
  dcontent.appendChild($("section",null,[$("h3",{text:L.identity}),idkv]));
  dcontent.appendChild($("section",null,[$("h3",{text:L.gdpr}),gkv]));
  dcontent.appendChild($("section",null,[$("h3",{text:L.assignmentsOf}),cdlist]));
  dcontent.appendChild($("section",null,[$("h3",{text:L.history}),tl]));
  drawer.classList.add("open");scrim.classList.add("open");
}
window.addEventListener("keydown",e=>{if(e.key==="Escape")closeDrawer();});

draw();
const pm=location.hash.match(/p:([A-Za-z0-9_]+)/); if(pm)openPerson(pm[1]); // deep-link a card: #p:<id>
</script></body></html>`;
}
