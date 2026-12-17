#!/usr/bin/env node
// Привратник публичного демо.
//
// Зачем он есть. У организма модель доступа «один хозяин»: токен открывает действующие страницы целиком.
// Интернету нужно другое — квота на посетителя, дневной потолок и рубильник. Это факты РАЗВЁРТЫВАНИЯ, той
// же природы, что порт: в картридж они не помещаются и не должны.
//
// Что он делает и чего не делает. Держит токен, считает запросы по адресу и за сутки, обрезает длину
// текста, кладёт сообщение в очередь организма и отдаёт готовую страницу. Не думает, не ходит к модели,
// ничего не хранит про человека, кроме счётчика в памяти.
import { createServer } from "node:http";

const PORT = Number(process.env.DEMO_PORT ?? 8890);
const DOOR = process.env.DEMO_DOOR ?? "http://127.0.0.1:8899";
const TOKEN = process.env.STEM_CELL_CONSOLE_TOKEN ?? "";
const CELL = process.env.DEMO_CELL ?? "triage-lite";
const PER_IP_HOUR = Number(process.env.DEMO_PER_IP_HOUR ?? 3);
const PER_DAY = Number(process.env.DEMO_PER_DAY ?? 50);
const MAX_CHARS = Number(process.env.DEMO_MAX_CHARS ?? 1200);
const OFF = process.env.DEMO_OFF === "1";

const hourly = new Map();
const day = { at: today(), used: 0 };
function today() { return new Date().toISOString().slice(0, 10); }
function quota(ip) {
  if (day.at !== today()) { day.at = today(); day.used = 0; }
  if (day.used >= PER_DAY) return { ok: false, why: "дневная норма демо исчерпана — приходите завтра" };
  const now = Date.now();
  const seen = (hourly.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  if (seen.length >= PER_IP_HOUR) return { ok: false, why: `не больше ${PER_IP_HOUR} прогонов в час с одного адреса` };
  seen.push(now); hourly.set(ip, seen); day.used++;
  return { ok: true };
}

const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };

createServer(async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0].trim();
  if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: !OFF, usedToday: day.used, perDay: PER_DAY });
  if (req.method !== "POST" || req.url !== "/run") return json(res, 404, { error: "POST /run" });
  if (OFF) return json(res, 503, { error: "демо временно выключено" });

  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 8000) return json(res, 413, { error: "слишком длинный запрос" }); }
  let text = "";
  try { text = String(JSON.parse(body || "{}").text ?? "").trim(); } catch { return json(res, 400, { error: "тело должно быть JSON" }); }
  if (text.length < 5) return json(res, 400, { error: "напишите жалобу в одну строку" });
  text = text.slice(0, MAX_CHARS);

  const q = quota(ip);
  if (!q.ok) return json(res, 429, { error: q.why });

  try {
    const run = await fetch(`${DOOR}/cell/${CELL}/run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "idempotency-key": `demo:${Date.now()}:${Math.random().toString(36).slice(2)}` },
      body: JSON.stringify({ text }),
    });
    if (!run.ok) return json(res, 502, { error: `организм ответил ${run.status}` });
    return json(res, 200, { ok: true });
  } catch (e) {
    return json(res, 502, { error: `организм недоступен: ${String(e && e.message || e)}` });
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`привратник демо на 127.0.0.1:${PORT} → ${DOOR}/cell/${CELL}  · ${PER_IP_HOUR}/час на адрес, ${PER_DAY}/сутки${OFF ? " · ВЫКЛЮЧЕНО" : ""}`);
});
