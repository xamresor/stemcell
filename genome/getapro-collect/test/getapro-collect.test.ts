// The parser, argued with on the REAL listing GetaPro served on 2026-10-28 and REAL job pages of 2026-09-10 and
// 2026-10-28 (test/fixtures), and the cell through layer 2 in fixture mode — no network in either.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { ListingUnreadable, parseListing } from "../steps/listing.js";
import { PageUnreadable, extractJob } from "../steps/page.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const FIXTURES = join(CELL_ROOT, "test", "fixtures");
const IT = "13-internets-un-it-pakalpojumi";
const NOW = Date.parse("2026-10-28T09:00:00Z");
const LISTING = readFileSync(join(FIXTURES, `listing-${IT}.html`), "utf8");

const REGISTRY = new StaticRegistry([
  { name: "getapro-collect", domain: "leads", workflow: "getapro-collect", consumes: ["task.leads.getapro_scan_due"], produces: ["task.leads.collected"], cell_contract_version: 1 },
  { name: "lead-triage", domain: "leads", workflow: "lead-triage", consumes: ["task.leads.collected"], produces: ["task.leads.judged"], cell_contract_version: 1 },
]);

test("the manifest: woken by its own tick, speaks the rails' type, cannot spend, asks no permission", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.consumes, ["task.leads.getapro_scan_due"], "its own 15-minute tick, not ss.lv's hourly one");
  assert.deepEqual(m.produces, ["task.leads.collected"], "the same type sslv-it-collect speaks, so triage needs no second inlet");
  assert.deepEqual(m.effects, []);
  assert.ok(!m.needs.includes("model"));
  assert.equal(m.serve, undefined);
});

test("the real listing parses: ten cards, the id and the link out of base64, the budget when printed", () => {
  const cards = parseListing(IT, LISTING);
  assert.equal(cards.length, 10);
  const first = cards[0]!;
  assert.equal(first.id, "486797");
  assert.equal(first.url, "https://getapro.lv/job/details/486797", "data-href is base64 of the job's path");
  assert.equal(first.title, "SEO speciālists");
  assert.equal(first.service, "SEO optimizācija");
  assert.equal(first.city, "Rīga");
  assert.equal(first.status, "Approved");
  assert.equal(first.publishedIso, "2026-10-27T00:00:00.000Z");
  assert.match(first.snippet, /^Labdien!/);
  assert.ok(!/[<>]/.test(first.snippet), "markup is stripped — a model is never handed HTML");
  assert.equal(cards[1]!.price, "Līdz 70,00€");
  assert.equal(first.price, "", "no budget printed, none invented");
  assert.equal(new Set(cards.map((c) => c.id)).size, cards.length);
});

test("a page without cards is a broken layout or a stub, long or short — never an empty category", () => {
  assert.throws(() => parseListing(IT, "<html>" + "x".repeat(6000) + "</html>"), ListingUnreadable);
  assert.throws(() => parseListing(IT, "<html><body>Too many requests</body></html>"), ListingUnreadable);
});

test("the real job pages give the full text, the service, the start date and the city", () => {
  const p = extractJob(readFileSync(join(FIXTURES, "job-459821.html"), "utf8"));
  assert.equal(p.title, "Услуги программиста");
  assert.ok(p.text.length > 400, `expected the description, got ${p.text.length} characters`);
  assert.match(p.text, /Dokan Pro|WCFM/);
  assert.equal(p.service, "Programmēšana");
  assert.equal(p.startDate, "10 augusts 2026");
  assert.equal(p.city, "Rīga");
  assert.equal(p.status, "Approved");
  const q = extractJob(readFileSync(join(FIXTURES, "job-486797.html"), "utf8"));
  assert.match(q.text, /ihriga\.lv/);
  assert.throws(() => extractJob("<html><body>gone</body></html>"), PageUnreadable);
  assert.throws(() => extractJob("x".repeat(600)), /no \.tab-intro/);
});

function fixture(cfg: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "sc3-getapro-"));
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "getapro-collect.json"), JSON.stringify({ fixtureDir: FIXTURES, categories: [IT], ...cfg }));
  return {
    root,
    medium,
    open: () => Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY }),
    cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
const payloadOf = (c: { body: string } | undefined) => (c ? ((JSON.parse(c.body) as { metadata?: Record<string, Record<string, unknown>> }).metadata?.["stemcell.payload"] ?? {}) : {});
const seenOf = (root: string) => JSON.parse(readFileSync(join(root, "out", "cells", "getapro-collect", "seen.json"), "utf8")) as string[];

test("a scan turns the open jobs into listings in the rails' shape, and the next scan is silence", async () => {
  const f = fixture();
  const cell = await f.open();
  const r = await cell.invoke({}, { type: "task.leads.getapro_scan_due", idempotencyKey: "tick:1" });
  assert.equal(r.status, "ok", r.error ?? "");
  const p = payloadOf(f.medium.delivery.claimNext("lead-triage")) as { source: string; fresh: Record<string, unknown>[]; counts: Record<string, number>; pagesFailed: unknown[] };
  assert.equal(p.source, "getapro");
  assert.equal(p.fresh.length, 10);
  const seo = p.fresh.find((l) => l["id"] === "486797")!;
  assert.equal(seo["source"], "getapro");
  assert.equal(seo["url"], "https://getapro.lv/job/details/486797");
  assert.match(String(seo["fullText"]), /ihriga\.lv/, "the page's text travels, not the card's clipped snippet");
  assert.equal(seo["bodyKind"], "text");
  assert.equal(p.fresh.find((l) => l["id"] === "486765")!["price"], "Līdz 70,00€");
  // only one job page is a fixture: the other nine travel with the card's snippet and are counted
  assert.equal(p.counts["enriched"], 1);
  assert.equal(p.counts["pagesFailed"], 9);
  assert.equal(p.fresh.filter((l) => l["bodyKind"] === "metadata-only").length, 9);
  assert.equal(seenOf(f.root).length, 10);

  const again = await cell.invoke({}, { type: "task.leads.getapro_scan_due", idempotencyKey: "tick:2" });
  assert.equal(again.status, "ok", again.error ?? "");
  assert.equal(f.medium.delivery.claimNext("lead-triage"), undefined, "nothing new, nothing said");
  f.cleanup();
});

test("a listing that answers with no cards stops the run for a person — never «no new jobs»", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-getapro-broken-"));
  writeFileSync(join(dir, `listing-${IT}.html`), "<html>" + "<div class=\"other\">x</div>".repeat(400) + "</html>");
  const f = fixture({ fixtureDir: dir });
  const cell = await f.open();
  const r = await cell.invoke({}, { type: "task.leads.getapro_scan_due", idempotencyKey: "tick:3" });
  assert.notEqual(r.status, "ok", "a broken layout is not a quiet success");
  assert.match(JSON.stringify(r), /P1-GETAPRO-PARSE-EMPTY/);
  assert.equal(f.medium.delivery.claimNext("lead-triage"), undefined);
  assert.ok(!existsSync(join(f.root, "out", "cells", "getapro-collect", "seen.json")));
  f.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
