// The page, and the only thing this cell owns: a judgement about what a person needs to see.
//
// It gets the projection as data (the `watch` step asked layer 2 for view = "inbox") and writes two
// files: the page a person opens and the same thing as JSON, because a machine asking "what is stuck"
// should not have to parse HTML.
//
// No framework, everything escaped, and the reply form mints its own idempotency key: a double-clicked
// button is one message, and invariant 5 is easier to believe when you can see it in the markup.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hanging, msLeft } from "./decisions.mjs";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ago = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
};

const card = (i, nowMs) => `<div class="card item">
  <div><b>${esc(i.cell)}</b> · ${esc(i.taskKey)} <span class="muted">step ${esc(i.step)} · ${ago(nowMs - Date.parse(i.ts))} ago</span></div>
  <div class="note">${esc(i.note ?? "(причина не записана — старое событие)")}</div>
  <form class="rf" onsubmit="return sendReply(this)">
    <input type="hidden" name="target" value="${esc(i.cell)}">
    <input type="hidden" name="taskKey" value="${esc(i.taskKey)}">
    <input type="hidden" name="runId" value="${esc(i.runId)}">
    <input name="text" required maxlength="500" placeholder="ответ человека — решение, «сделал, перезапускай»…">
    <button>ответить</button>
  </form>
  <div class="muted hint">карточка закроется сама: устрани причину, и первый ok-прогон той же задачи её уберёт</div>
</div>`;

// A DECISION card. Two things a needs_human card does not have, and they are the whole point of the
// store: whose job this is, and by when. A decision with neither waits forever and nobody notices.
const left = (ms) => {
  const abs = Math.abs(ms);
  const n = abs < 3_600_000 ? `${Math.round(abs / 60_000)}m` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)}h` : `${Math.round(abs / 86_400_000)}d`;
  return ms >= 0 ? `осталось ${n}` : `просрочено на ${n}`;
};

const decisionCard = (d, nowMs) => {
  const ms = msLeft(d, nowMs);
  const late = d.state === "overdue";
  return `<div class="card decision${late ? " late" : ""}">
  <div><span class="pill">решение</span> <b>${esc(d.title)}</b></div>
  <div class="who">хозяин: <b>${esc(d.owner)}</b> · срок ${esc(d.dueAt.slice(0, 16).replace("T", " "))} · ${esc(left(ms))}${d.askedBy ? ` · спросил ${esc(d.askedBy)}` : ""}</div>
  ${d.detail ? `<div class="note">${esc(d.detail)}</div>` : ""}
  <form class="rf" onsubmit="return sendDecision(this)">
    <input type="hidden" name="id" value="${esc(d.id)}">
    <select name="chose">${d.options.map((o) => `<option value="${esc(o)}">${esc(d.labels?.[o] ?? o)}</option>`).join("")}</select>
    <input name="who" maxlength="80" placeholder="кто решает" value="${esc(d.owner)}">
    <button>решить</button>
    ${d.wordsFor ? `<textarea name="text" rows="4" aria-label="свои слова">${esc(d.wordsFrom ?? "")}</textarea><div class="muted hint">текст уходит, если выбрано «${esc(d.labels?.[d.wordsFor] ?? d.wordsFor)}»</div>` : ""}
  </form>
  ${d.didInstead ? `<div class="note">решено <b>${esc(d.chose ?? "")}</b>, а сделано <b>${esc(d.didInstead)}</b>${d.correctedBy ? ` · записал ${esc(d.correctedBy)}` : ""}${d.correctionNote ? ` · ${esc(d.correctionNote)}` : ""}</div>` : ""}
  ${late ? `<div class="muted hint">срок прошёл, и это НЕ согласие: молчание ничего не разрешает</div>` : `<div class="muted hint">пока не выбрано — ничто ниже по течению не двинется</div>`}
</div>`;
};

export function renderInbox(view, nowMs, decisions = [], lost = "") {
  const open = view?.open ?? [];
  const waitingOn = hanging(decisions);
  const overdue = waitingOn.filter((d) => d.state === "overdue").length;
  const body = `<h1>🖐 human-inbox <span class="muted">${open.length} застряло · ${waitingOn.length} решений${overdue ? ` (${overdue} просрочено)` : ""}</span></h1>
${lost ? `<div class="card decision late"><b>${esc(lost)}</b></div>` : ""}
${waitingOn.length ? `<h2>решения — у каждого хозяин и срок</h2>${waitingOn.map((d) => decisionCard(d, nowMs)).join("")}` : ""}
<h2>застряло — никто ничего не выбирает, надо чинить</h2>
<div class="muted">каждая карточка = прогон needs_human, который никакой более поздний ok той же задачи ещё не закрыл</div>
${open.map((i) => card(i, nowMs)).join("") || `<div class="card muted">пусто — организм никого не ждёт 🎉</div>`}`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>human-inbox</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#e6edf3;--muted:#8b949e;--warn:#d29922}
@media (prefers-color-scheme: light){:root{--bg:#f6f8fa;--panel:#fff;--border:#d0d7de;--fg:#1f2328;--muted:#656d76}}
*{box-sizing:border-box}body{margin:0;padding:20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-width:900px}
h1{font-size:18px;margin:0 0 4px}a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:10px;overflow-x:auto}
.item .note{color:var(--warn);margin:6px 0}
.item .note,.decision .note{white-space:pre-wrap}
.rf{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.rf textarea{flex:1 0 100%;background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--fg);padding:6px 8px;font:inherit}
.rf input[name=text]{flex:1;background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--fg);padding:6px 8px;font:inherit}
.rf button{background:#238636;color:#fff;border:0;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer}
.hint{margin-top:6px;font-size:12px}.muted{color:var(--muted)}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:18px 0 8px;font-weight:600}
.decision{border-left:3px solid #58a6ff}
.decision.late{border-left-color:#f85149}
.pill{background:#1f6feb;color:#fff;border-radius:999px;padding:1px 8px;font-size:11px}
.decision.late .pill{background:#f85149}
.who{color:var(--muted);font-size:12px;margin:4px 0}
.rf select,.rf input[name=who]{background:var(--bg);border:1px solid var(--border);border-radius:6px;color:var(--fg);padding:6px 8px;font:inherit}
</style></head><body>${body}
<script>
// One key per submission, minted here: a double-clicked button is one message on the wire.
function sendReply(f){
  const d = Object.fromEntries(new FormData(f));
  const key = "reply:" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  f.querySelector("button").disabled = true;
  fetch("reply", {method:"POST", headers:{"content-type":"application/json","idempotency-key":key}, body: JSON.stringify(d)})
    .then(r => { if(!r.ok) throw new Error(r.status); location.reload(); })
    .catch(() => { f.querySelector("button").disabled = false; alert("не ушло — смотри лог окна"); });
  return false;
}
// A decision goes through the queue like everything else — /decide is an invoke route, not a private
// door (LAYERS R1). One key per submission, so a double-clicked button is one answer. The key is not made of the choice:
// an answer that was refused for want of words would then block the one that has them.
function sendDecision(f){
  const d = Object.fromEntries(new FormData(f));
  f.querySelector("button").disabled = true;
  fetch("decide", {method:"POST", headers:{"content-type":"application/json","idempotency-key":"decide:" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()))}, body: JSON.stringify({decide:d})})
    .then(r => { if(!r.ok) throw new Error(r.status); location.reload(); })
    .catch(() => { f.querySelector("button").disabled = false; alert("не ушло — смотри лог окна"); });
  return false;
}
// the journal stream: something changed, so what is on screen is already old
new EventSource("events").onmessage = () => { document.title = "• human-inbox"; };
</script></body></html>`;
}

export default async function draw(ctx) {
  const view = ctx.state.watch;
  const decisions = ctx.state.pending?.decisions ?? [];
  // Layer 2 reads the emission off the LAST step's output, and the step that decides things is the one
  // before this. So it is forwarded rather than re-derived — drawing a page must never be able to
  // change WHAT was announced, only to carry it. (Found by the visa test: a signed decision was
  // recorded, the page was correct, and nothing reached cell-smith.)
  const emit = ctx.state.pending?.emit ?? [];
  const dir = ctx.paths.cellOut;
  mkdirSync(dir, { recursive: true });
  const page = join(dir, "inbox.html");
  const json = join(dir, "inbox.json");
  writeFileSync(page, renderInbox(view, Date.now(), decisions, ctx.state.pending?.lost));
  // The JSON carries both, because a machine asking "what is this organism waiting for" wants the
  // decisions too — and a decision with an owner and a deadline is the answer it can act on.
  writeFileSync(json, JSON.stringify({ ...(view ?? { open: [], cells: [] }), decisions: hanging(decisions) }, null, 2));
  return {
    output: {
      waiting: view?.open?.length ?? 0,
      cells: view?.cells ?? [],
      decisions: hanging(decisions).length,
      ...(ctx.state.pending?.lost ? { lost: ctx.state.pending.lost } : {}),
      ...(emit.length ? { emit } : {}),
    },
    evidence: [page, json],
  };
}
