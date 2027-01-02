// contacts-import: the CSV reader and the merge argued with directly, and the cell through layer 2.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryDelivery, MemoryJournal, Ledger, fixedClock } from "@stem-cell/medium";
import { Cell, StaticRegistry, parseManifest } from "@stem-cell/cell";
import { parseCsv, rowsFrom, toIsoDate } from "../steps/csv.js";
import { localDay, merge } from "../steps/write-step.js";
import { readStore } from "../steps/store.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ORG_ROOT = join(CELL_ROOT, "..", "..");
const TODAY = "2026-09-10";
const NOW = Date.parse(`${TODAY}T09:00:00Z`);
const EMPTY = { people: [], companies: [], assignments: [], candidacies: [], activities: [] };
const O = { today: TODAY, source: "import:test.csv", retentionDays: 1095, legalBasis: "legitimate_interest" };

// LinkedIn's real shape: three lines of notes, then the header
const LINKEDIN = [
  "Notes:",
  '"When exporting your connection data, you may notice that some of the email addresses are missing."',
  "",
  "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
  'Anna,Berg,https://www.linkedin.com/in/annaberg,,UNICEF Geneva,"Staff Development Officer",12 Mar 2024',
  "Tom,Reed,https://www.linkedin.com/in/tomreed,tom.reed@example.com,KPMG,Partner,03 Jan 2026",
  ',,https://www.linkedin.com/in/nobody,,,,',
].join("\n");

test("the manifest: zero LLM, writes into the client's territory, one door for a person to start it", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.ok(!m.needs.includes("model"));
  assert.deepEqual(m.effects, ["territory.write"]);
  assert.deepEqual(m.consumes, ["task.crm.import_requested"]);
  assert.deepEqual(m.steps.map((s) => `${s.name}:${s.executor}`), ["parse:code", "write:code"]);
});

test("csv: quotes, doubled quotes, CRLF and a BOM", () => {
  const rows = parseCsv('\uFEFFa,b\r\n"x, y","he said ""hi"""\r\n');
  assert.deepEqual(rows, [["a", "b"], ["x, y", 'he said "hi"']]);
  assert.equal(toIsoDate("12 Mar 2024"), "2024-03-12");
  assert.equal(toIsoDate("March 3, 2024"), "2024-03-03");
  assert.equal(toIsoDate("2026-01-05T10:00:00Z"), "2026-01-05");
  assert.equal(toIsoDate("05.01.2026"), "2026-01-05");
  assert.equal(toIsoDate("yesterday"), undefined);
});

test("rows: a LinkedIn export is read past its notes, a row without a name is skipped and counted", () => {
  const p = rowsFrom(LINKEDIN);
  assert.ok(!("error" in p));
  if ("error" in p) return;
  assert.equal(p.headerLine, 4);
  assert.equal(p.rows.length, 2);
  assert.deepEqual(p.rows[0], { first_name: "Anna", last_name: "Berg", emails: [], tags: [], organisation: "UNICEF Geneva", title: "Staff Development Officer", linkedin_url: "https://www.linkedin.com/in/annaberg", last_contact: "2024-03-12" });
  assert.deepEqual(p.rows[1]!.emails, ["tom.reed@example.com"]);
  assert.deepEqual(p.skipped, [{ line: 7, why: "no name" }]);
  assert.match((rowsFrom("foo,bar\n1,2") as { error: string }).error, /no header row/);
  const full = rowsFrom("Name,Email\nJānis Bērziņš,janis@example.lv");
  if (!("error" in full)) assert.deepEqual([full.rows[0]!.first_name, full.rows[0]!.last_name], ["Jānis", "Bērziņš"]);
});

test("merge: new rows become cards with provenance and a real last-contact date; a known person is filled in, never overwritten", () => {
  const p = rowsFrom(LINKEDIN);
  if ("error" in p) throw new Error(p.error);
  const first = merge(EMPTY, p.rows, O);
  assert.equal(first.created, 2);
  assert.equal(first.organisations, 2);
  const anna = first.people.find((x) => x.first_name === "Anna")!;
  assert.equal(anna.gdpr.source_of_data, "import:test.csv");
  assert.equal(anna.gdpr.last_contact_date, "2024-03-12", "connected-on is the last contact we know of — so 'gone quiet' works from day one");
  assert.equal(anna.gdpr.delete_after, "2027-03-12");

  // the book already knows Anna with a different title — the import must not flatten it
  const store = { ...EMPTY, people: first.people.map((x) => (x.first_name === "Anna" ? { ...x, current_title: "Head of Learning" } : x)), companies: first.companies };
  const again = merge(store, p.rows, O);
  assert.equal(again.created, 0);
  assert.equal(again.matched, 2);
  assert.equal(again.people.length, 0, "nothing changed → nothing rewritten");
  assert.equal(store.people.find((x) => x.first_name === "Anna")!.current_title, "Head of Learning");
});

const REGISTRY = new StaticRegistry([
  { name: "contacts-import", domain: "crm", workflow: "contacts-import", consumes: ["task.crm.import_requested"], produces: ["task.crm.imported", "task.crm.refresh_due", "task.comms.telegram_reply_requested", "task.comms.mail_send_requested"], cell_contract_version: 1 },
  { name: "crm-gather", domain: "observability", workflow: "crm-gather", consumes: ["task.crm.refresh_due"], produces: [], cell_contract_version: 1 },
  { name: "telegram-gateway", domain: "comms", workflow: "chat", consumes: ["task.comms.telegram_reply_requested"], produces: [], cell_contract_version: 1 },
]);

async function open() {
  const root = mkdtempSync(join(tmpdir(), "sc3-import-"));
  const dataDir = join(root, "book");
  mkdirSync(join(dataDir, "import"), { recursive: true });
  writeFileSync(join(dataDir, "import", "connections.csv"), LINKEDIN);
  writeFileSync(join(root, "secret.csv"), "First Name,Last Name\nNot,Yours");
  mkdirSync(join(root, "out", "config", "cells"), { recursive: true });
  writeFileSync(join(root, "out", "config", "organism.json"), JSON.stringify({ effects_allow: ["territory.write"], budget_usd_per_day: 5 }));
  writeFileSync(join(root, "out", "config", "cells", "contacts-import.json"), JSON.stringify({ dataDir }));
  const clock = fixedClock(NOW);
  const medium = { delivery: new MemoryDelivery({ clock }), journal: new MemoryJournal(clock), budget: new Ledger(join(root, "out", "budget.sqlite"), { limitUsd: 1, clock }), clock };
  const cell = await Cell.open({ cellRoot: CELL_ROOT, orgRoot: ORG_ROOT, instanceRoot: root, medium, registry: REGISTRY });
  return { cell, root, dataDir, medium, cleanup: () => { medium.budget.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("through layer 2: 'import connections.csv' → cards on disk, a refresh for the board, a summary to the chat", async () => {
  const f = await open();
  const r = await f.cell.invoke({ file: "connections.csv", chat_id: 777, source: "tg:1" }, { type: "task.crm.import_requested", idempotencyKey: "imp:1" });
  assert.equal(r.status, "ok", r.error ?? "");
  assert.equal(readStore(f.dataDir).people.length, 2);
  assert.equal(readStore(f.dataDir).companies.length, 2);
  assert.deepEqual(r.emitted.flatMap((e) => e.delivered).sort(), ["crm-gather", "telegram-gateway"]);
  const tg = (JSON.parse(f.medium.delivery.claimNext("telegram-gateway")!.body) as { metadata: Record<string, Record<string, unknown>> }).metadata["stemcell.payload"]!;
  assert.match(String(tg["text"]), /2 new people, 0 already in the book, 2 new organisations, 1 rows skipped/);
  f.cleanup();
});

test("through layer 2: a path outside the import folder is refused unread", async () => {
  const f = await open();
  const r = await f.cell.invoke({ file: "../../secret.csv", source: "tg:2" }, { type: "task.crm.import_requested", idempotencyKey: "imp:2" });
  assert.equal(r.status, "needs_human");
  assert.match(r.error ?? "", /outside the import folder/);
  assert.equal(readStore(f.dataDir).people.length, 0);
  f.cleanup();
});

test("today is the owner's day: after midnight in Riga it is no longer yesterday, whatever UTC says", () => {
  const ms = Date.parse("2026-09-10T22:30:00Z");
  assert.equal(localDay(ms, "Europe/Riga"), "2026-09-11");
  assert.equal(localDay(ms, "Europe/London"), "2026-09-10");
  assert.equal(localDay(ms, undefined), "2026-09-10", "no zone configured: UTC, as before");
});

test("dates: a day the calendar does not have is not a date; the American order is a setting, never a guess", () => {
  for (const bad of ["2024-02-31", "31 Feb 2024", "February 30, 2024", "32.01.2026", "2024-13-01"]) assert.equal(toIsoDate(bad), undefined, bad);
  assert.equal(toIsoDate("29 Feb 2024"), "2024-02-29");
  assert.equal(toIsoDate("03/04/2024"), "2024-04-03");
  assert.equal(toIsoDate("03/04/2024", "mdy"), "2024-03-04");
  assert.equal(toIsoDate("05.01.2026", "mdy"), "2026-01-05", "dots are day first everywhere");
  assert.equal(toIsoDate("03/25/2024 10:22", "mdy"), "2024-03-25");
});

test("rows: an impossible day-first date stops the whole file; a broken one costs its own row and says why", () => {
  const american = "Name,Last Contact\nAnna Berg,03/04/2024\nTom Reed,03/25/2024";
  assert.match((rowsFrom(american) as { error: string }).error, /line 3: "03\/25\/2024".*dateOrder/, "the row above it was misread too, and nothing shows it");
  const read = rowsFrom(american, "mdy");
  assert.ok(!("error" in read));
  assert.deepEqual(read.rows.map((r) => r.last_contact), ["2024-03-04", "2024-03-25"]);

  const broken = rowsFrom("Name,Last Contact\nAnna Berg,31/02/2024\nTom Reed,n/a");
  assert.ok(!("error" in broken));
  assert.deepEqual(broken.skipped, [{ line: 2, why: 'unreadable date "31/02/2024"' }]);
  assert.equal(broken.rows.length, 1, "«n/a» is an empty cell in words");
});

test("through layer 2: an American file writes nothing and asks for the setting", async () => {
  const f = await open();
  writeFileSync(join(f.dataDir, "import", "usa.csv"), "Name,Last Contact\nAnna Berg,03/04/2024\nTom Reed,03/25/2024");
  const r = await f.cell.invoke({ file: "usa.csv", source: "tg:3" }, { type: "task.crm.import_requested", idempotencyKey: "imp:3" });
  assert.equal(r.status, "needs_human");
  assert.match(r.error ?? "", /dateOrder/);
  assert.equal(readStore(f.dataDir).people.length, 0);
  f.cleanup();
});

test("merge: a card without addresses and labels is still a card", () => {
  const dir = mkdtempSync(join(tmpdir(), "sc3-bare-"));
  mkdirSync(join(dir, "person"));
  writeFileSync(join(dir, "person", "p_tom.json"), JSON.stringify({ id: "p_tom", first_name: "Tom", last_name: "Reed", status: "active" }));
  const p = rowsFrom(LINKEDIN);
  if ("error" in p) throw new Error(p.error);
  const r = merge(readStore(dir), p.rows, O);
  assert.deepEqual([r.created, r.matched], [1, 1]);
  assert.deepEqual(r.people.find((x) => x.id === "p_tom")!.emails, ["tom.reed@example.com"]);
  rmSync(dir, { recursive: true, force: true });
});
