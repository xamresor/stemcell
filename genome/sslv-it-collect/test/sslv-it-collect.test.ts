// The parser, argued with on the REAL feeds ss.lv served on 2026-08-18 (test/fixtures/*.xml), and the
// cell through layer 2 in fixture mode — no network in either.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest, type StepContext } from "@stem-cell/cell";
import { FeedUnreadable, bodyKindOf, onlyNew, parseFeed, textOf } from "../steps/rss.js";
import { PageUnreadable, extractBody } from "../steps/page.js";
import fetchStep from "../steps/fetch-step.js";
import enrichStep from "../steps/enrich-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const FIXTURES = join(CELL_ROOT, "test", "fixtures");
const NOW = Date.parse("2026-08-18T09:00:00Z");

const REGISTRY = new StaticRegistry([
  { name: "sslv-it-collect", domain: "leads", workflow: "sslv-it-collect", consumes: ["task.leads.scan_due"], produces: ["task.leads.collected"], cell_contract_version: 1 },
  { name: "lead-triage", domain: "leads", workflow: "lead-triage", consumes: ["task.leads.collected"], produces: ["task.leads.judged"], cell_contract_version: 1 },
]);

test("the manifest asks for no permission and cannot spend", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.effects, [], "reading a public feed is not an effect — egress belongs to the step that hands a listing to a model");
  assert.ok(!m.needs.includes("model"), "a gateway cell that pays a model is a gateway cell that will interpret an inbox");
  assert.deepEqual(m.consumes, ["task.leads.scan_due"]);
  assert.deepEqual(m.produces, ["task.leads.collected"]);
  assert.equal(m.serve, undefined, "this half is a worker; screens belong to a storefront");
});

test("a real ss.lv feed parses into listings with a stable id", () => {
  const items = parseFeed("programmer", readFileSync(join(FIXTURES, "programmer.xml"), "utf8"));
  assert.ok(items.length >= 10, `expected the feed's items, got ${items.length}`);
  const first = items[0]!;
  assert.match(first.url, /^https:\/\/www\.ss\.lv\/msg\/lv\/work\/are-required\//);
  assert.match(first.id, /^[a-z0-9]{3,12}$/i, "the id is the last path segment of the message URL");
  assert.equal(first.source, "ss.lv");
  assert.equal(first.feed, "programmer");
  assert.ok(first.title.length > 5 && !first.title.endsWith("..."), "the feed truncates titles; the trailing ellipsis is dropped");
  // MEASURED 2026-08-18, and the reason this cell has an enrich step at all: ss.lv's description is
  // often ONLY labels, while the advert's text sits in the (truncated) title. A body field that is
  // present, well-formed and empty of meaning is worse than a missing one, so the kind is stated.
  assert.ok(["text", "metadata-only"].includes(first.bodyKind));
  assert.ok(items.some((i) => i.bodyKind === "metadata-only"), "the live feed really does serve label-only descriptions");
  assert.ok(!/[<>]/.test(first.body), "markup is stripped, so a model is never handed HTML to interpret");
  assert.match(first.publishedIso, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length, "ids are unique inside one feed");
});

test("a label-only description is called what it is, and prose is not", () => {
  assert.equal(bodyKindOf("Kompānija: SIA Ltt\nDarba dienas: Darbadienas\nDarba laiks: 8.00 - 17.00\nApskatīt sludinājumu"), "metadata-only");
  assert.equal(bodyKindOf("Meklējam pieredzējušu izstrādātāju konkrētam e-komercijas projektam, kur jāpārceļ veikals uz citu platformu un jāsaglabā SEO."), "text");
});

test("the advert's own page gives the text the feed withheld", () => {
  const html = readFileSync(join(FIXTURES, "msg-kbimg.html"), "utf8");
  const text = extractBody(html);
  assert.ok(text.length > 400, `expected the advert body, got ${text.length} characters`);
  assert.match(text, /Shopify|izstrādātāj/i);
  assert.ok(!/[<>]/.test(text), "markup never reaches a model");
  assert.throws(() => extractBody("<html><body>we redesigned</body></html>"), PageUnreadable);
});

test("the company is read when the feed states one, and never invented", () => {
  const items = parseFeed("programmer", readFileSync(join(FIXTURES, "programmer.xml"), "utf8"));
  assert.ok(items.some((i) => i.company.length > 1), "at least one listing states «Kompānija:»");
  for (const i of items) assert.ok(!/kompānija/i.test(i.company), "the label is not part of the value");
});

test("a document that is not RSS is a fault, not an empty day", () => {
  assert.throws(() => parseFeed("programmer", "<!DOCTYPE html><html><body>maintenance</body></html>"), FeedUnreadable);
  assert.throws(() => parseFeed("programmer", ""), FeedUnreadable);
  // items we cannot recognise: the shape changed under us
  assert.throws(() => parseFeed("programmer", "<rss><channel><item foo='1'><linkz>x</linkz></item></channel></rss>"), FeedUnreadable);
});

test("an empty category is legitimate and quiet", () => {
  const items = parseFeed("web-designer", "<rss version='2.0'><channel><title>x</title></channel></rss>");
  assert.deepEqual(items, [], "a category with no vacancies is not a defect");
});

test("ss.lv writes an empty category as one blank item, and that is quiet too", () => {
  const xml = "<rss version=\"2.0\"><channel><title>Web dizaineris</title><ttl>5</ttl>\n\t<item></item>\n</channel></rss>";
  assert.deepEqual(parseFeed("web-designer", xml), []);
  assert.throws(() => parseFeed("web-designer", "<rss><channel><item><title>x</title></item></channel></rss>"), FeedUnreadable, "an item with content and no link is still a fault");
});

test("dedupe drops what was announced before and what repeats inside one run", () => {
  const a = { id: "kbimg", source: "ss.lv" as const, feed: "programmer", url: "u", title: "t", body: "b", company: "", schedule: "", bodyKind: "text" as const, publishedIso: "", fullText: "" };
  const fresh = onlyNew([a, { ...a }, { ...a, id: "other" }], new Set(["seen-one"]));
  assert.deepEqual(fresh.map((f) => f.id), ["kbimg", "other"]);
  assert.deepEqual(onlyNew([a], new Set(["kbimg"])), []);
});

test("entities and line breaks come back as text", () => {
  assert.equal(textOf("a&nbsp;b<br/>c &amp; d"), "a b\nc & d");
});

async function openCell(root: string) {
  const clock = fixedClock(NOW);
  const medium = {
    delivery: new MemoryDelivery({ clock }),
    journal: new MemoryJournal(clock),
    budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }),
    clock,
  };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  return { cell, medium };
}

function targetConfig(root: string, patch: Record<string, unknown>) {
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "cells", "sslv-it-collect.json"), JSON.stringify({ fixtureDir: FIXTURES, minIntervalMs: 0, ...patch }));
}

test("a scan reads the feeds, announces only new listings, and the second scan announces nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-sslv-"));
  targetConfig(root, { feeds: ["programmer", "web-designer"] });
  const { cell, medium } = await openCell(root);

  const first = await cell.invoke({}, { idempotencyKey: "scan:1" });
  assert.equal(first.status, "ok", first.error ?? "");
  assert.equal(first.costUsd, 0, "no model, no money");
  const one = medium.delivery.claimNext("lead-triage");
  assert.ok(one, "the contact rule delivered it to whoever consumes task.leads.collected");
  const payload = JSON.parse(one.body).metadata["stemcell.payload"];
  assert.equal(payload.source, "ss.lv");
  assert.ok(payload.counts.read >= 10);
  assert.equal(payload.counts.fresh, payload.counts.read, "on a virgin instance everything is new");
  assert.ok(payload.fresh.every((l: { url: string }) => l.url.includes("ss.lv")));
  assert.ok(payload.counts.fresh > 0);
  assert.ok(payload.timing.feedMs >= 0 && typeof payload.timing.pageMs === "number", "time is measured per scan, not guessed");
  // the one listing we hold a page fixture for got its real text; the rest report a named gap
  const enriched = payload.fresh.find((l: { id: string }) => l.id === "kbimg");
  if (enriched) {
    assert.equal(enriched.bodyKind, "text");
    assert.ok(enriched.fullText.length > 400, "the page was read for the listing whose feed entry had no prose");
  }
  assert.ok(payload.counts.enriched + payload.counts.pagesFailed > 0, "label-only listings were either read or reported");

  // The second scan finds nothing new — and then says NOTHING on the wire. An envelope announcing
  // "zero new listings" would wake the cell that pays a model to judge them, which is how a quiet hour
  // becomes a bill. "Nothing to send" is a decision layer 2 supports, and this is where it earns its keep.
  const second = await cell.invoke({}, { idempotencyKey: "scan:2" });
  assert.equal(second.status, "ok", second.error ?? "");
  assert.equal(second.emitted.length, 0, "a scan with nothing new must not publish an envelope");
  assert.equal(medium.delivery.claimNext("lead-triage"), undefined, "nobody downstream is woken for nothing");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a feed that answers with rubbish stops the run for a person and still reports the feeds that worked", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-sslv-broken-"));
  const broken = join(root, "feeds");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "programmer.xml"), readFileSync(join(FIXTURES, "programmer.xml"), "utf8"));
  writeFileSync(join(broken, "web-designer.xml"), "<!DOCTYPE html><html>we redesigned the site</html>");
  targetConfig(root, { feeds: ["programmer", "web-designer"], fixtureDir: broken });
  const { cell, medium } = await openCell(root);

  const receipt = await cell.invoke({}, { idempotencyKey: "scan:broken" });
  assert.equal(receipt.status, "needs_human", receipt.error ?? "");
  assert.match(String(receipt.error ?? ""), /understood nothing|web-designer/i, "the reason names the feed, not just 'failed'");

  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("a missing feed file is a named gap, not a silent zero", async () => {
  const root = mkdtempSync(join(tmpdir(), "sc3-sslv-gap-"));
  targetConfig(root, { feeds: ["programmer", "no-such-feed"] });
  const { cell, medium } = await openCell(root);
  const receipt = await cell.invoke({}, { idempotencyKey: "scan:gap" });
  assert.equal(receipt.status, "ok", "three feeds read and one missing is still a day's work");
  const claimed = medium.delivery.claimNext("lead-triage");
  const p = JSON.parse(claimed!.body).metadata["stemcell.payload"];
  assert.equal(p.counts.unreachable, 1);
  assert.equal(p.unreachable[0].feed, "no-such-feed");
  medium.budget.close();
  rmSync(root, { recursive: true, force: true });
});

test("both requests to ss.lv carry a time limit: a silent server is a named gap, not a hung scan", async () => {
  const real = globalThis.fetch;
  const limited: boolean[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    limited.push(init?.signal instanceof AbortSignal);
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  try {
    const paths = { cellRoot: CELL_ROOT };
    const feeds = await fetchStep({ config: { feeds: ["programmer"], minIntervalMs: 0 }, paths, state: {} } as unknown as StepContext);
    assert.match(String(feeds.needsHuman), /unreachable: programmer \(.*timeout/);
    const pick = { fresh: [{ id: "a", url: "https://example.org/a", bodyKind: "metadata-only" }] };
    const pages = await enrichStep({ config: { minIntervalMs: 0 }, paths, state: { pick } } as unknown as StepContext);
    assert.match((pages.output as { pagesFailed: { why: string }[] }).pagesFailed[0]!.why, /timeout/);
    assert.deepEqual(limited, [true, true]);
  } finally {
    globalThis.fetch = real;
  }
});
