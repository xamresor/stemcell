// step "judge", the CODE path — a draft, running in the shadow of the model.
//
// The model's verdict is still the one that travels. This file answers the same question with plain rules
// and costs nothing, and layer 2 compares the two on the field that is the decision (`fit`, by listing id —
// see `[steps.compare]` in cell.toml). The agreement rate is the measurement: how much of this judgement is
// rules, and how much really needs a model. It is written BEFORE there is a window of stable runs, on
// purpose (2026-12-17, after trevhud/rote): waiting for stability first means paying the model while
// learning nothing about whether code could do the job.
//
// The rules are the prompt's rules, in the order the prompt gives them, as word lists in the three
// languages the listings come in (Latvian, Russian, English). Where the rules say nothing, the answer is
// "drop, unclear" — the same thing the prompt tells the model to do with a listing it cannot read.
import type { StepContext, StepResult } from "@stem-cell/cell";
import type { BriefOut } from "./brief-step.js";

export interface CodeVerdict { id: string; fit: "keep" | "drop"; why: string; pay: string; role: string }

const has = (text: string, words: string[]): string | undefined => words.find((w) => text.includes(w));

// a different profession that merely mentions computers, an internship, sales
const DROP_PROFESSION = ["prakse", "praktikant", "стажир", "стажёр", "internship", "intern ", "pārdevēj", "pārdošanas", "менеджер по продаж", "sales manager", "smm", "sociālo tīklu", "соцсет", "datora remont", "datoru remont", "ремонт компьютер", "ремонт ноутбук", "pc repair"];
// a vacancy in a stack the applicant does not have — only when no product is being ordered
const DROP_STACK = [".net", "c#", " java ", "java-", "1c", "1с", "embedded", "plc "];
// a client order for a whole product
const KEEP_PRODUCT = ["mājaslap", "mājas lap", "weblap", "website", "web site", "landing", "сайт", "лендинг", "interneta veikal", "e-veikal", "internetveikal", "online shop", "e-commerce", "интернет-магазин", "интернет магазин", "lietotn", "aplikācij", "mobile app", "мобильн", "приложени", "portāl", "portal", "портал", "admin panel", "админк", "crm"];
// work the applicant does: backend, integrations, data, automation
const KEEP_WORK = ["php", "laravel", "python", "backend", "back-end", "бэкенд", " api", "api ", "integrācij", "integration", "интеграц", "automatiz", "automation", "автоматиз", "datu apstrād", "datu bāz", "data extraction", "scraping", "scraper", "парсер", "парсинг", "database", "баз данных", "базу данных", "chatbot", "čatbot", "чат-бот", "telegram bot", "mākslīgā intelekta", "искусственн", "tech lead", "tehniskais vadītāj"];
// proofreading and editing — the owner takes these too
const KEEP_TEXT = ["korektūr", "rediģēšan", "korektor", "корректур", "редактур", "вычитк", "proofread", "copy edit"];
const ON_SITE = ["klātienē pilnu", "tikai klātienē", "только в офисе", "работа в офисе полный", "on-site full", "on site full"];

export function judgeListing(l: { id: string; title: string; text: string }): CodeVerdict {
  const t = ` ${l.title} ${l.text} `.toLowerCase();
  const verdict = (fit: "keep" | "drop", why: string, role = ""): CodeVerdict => ({ id: l.id, fit, why, pay: "unknown", role });
  if (!l.text.trim() && l.title.trim().length < 12) return verdict("drop", "rule: the listing is unclear — no text and a short title");
  const profession = has(t, DROP_PROFESSION);
  if (profession) return verdict("drop", `rule: a different profession or an internship ("${profession.trim()}")`);
  const site = has(t, ON_SITE);
  if (site) return verdict("drop", `rule: full time on site ("${site}")`);
  const product = has(t, KEEP_PRODUCT);
  if (product) return verdict("keep", `rule: an order for a whole product ("${product.trim()}")`, "product build");
  const stack = has(t, DROP_STACK);
  if (stack) return verdict("drop", `rule: only a stack the applicant does not have ("${stack.trim()}")`);
  const work = has(t, KEEP_WORK);
  if (work) return verdict("keep", `rule: backend, integration or automation work ("${work.trim()}")`, "backend work");
  const text = has(t, KEEP_TEXT);
  if (text) return verdict("keep", `rule: proofreading or editing ("${text}")`, "text editing");
  return verdict("drop", "rule: no rule recognised this work — unclear");
}

export default async function judgeCode(ctx: StepContext): Promise<StepResult> {
  const brief = ctx.state["brief"] as BriefOut | undefined;
  // The SAME shape the model answers in — one JSON object per line, under `text` — so the day this path is
  // promoted, the verify step reads it exactly as it reads the model today. A draft in its own shape would
  // pass the shadow and then break the cell at promotion.
  return { output: { text: (brief?.sent ?? []).map((l) => JSON.stringify(judgeListing(l))).join("\n") } };
}
