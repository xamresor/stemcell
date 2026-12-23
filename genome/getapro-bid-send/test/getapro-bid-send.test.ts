// The bid view, argued with on REAL GetaPro answers of 2026-10-28 (tokens scrubbed), and the send flow against a
// mock site — no network, no session.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest, type StepContext } from "@stem-cell/cell";
import { readView, tomorrow, formOf } from "../steps/bid.js";
import { send, type Http } from "../steps/send-step.js";

const CELL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES = join(CELL_ROOT, "test", "fixtures");
const fx = (f: string) => readFileSync(join(FIXTURES, f), "utf8");
const NOW = Date.parse("2026-10-28T09:00:00Z");

test("the manifest: one imperative in, one outcome out, the only marketplace effect, the session by name", () => {
  const m = parseManifest(readFileSync(join(CELL_ROOT, "cell.toml"), "utf8"));
  assert.deepEqual(m.consumes, ["task.leads.bid_send_requested"]);
  assert.deepEqual(m.produces, ["task.leads.bid_sent"]);
  assert.deepEqual(m.effects, ["external.send"]);
  assert.ok(!m.needs.includes("model"), "a sender that thinks is a sender that rewrites");
});

test("the three real views: a form with its token, a placed bid with its number, a dead session", () => {
  assert.deepEqual(readView(fx("view-486797-form.html")), { kind: "form", token: "TEST-TOKEN" });
  assert.deepEqual(readView(fx("view-486562-bid.html")), { kind: "placed", position: 13, total: 13 });
  assert.deepEqual(readView(fx("view-486797-anon.html")), { kind: "logged-out" });
  assert.equal(readView("<html>something else</html>").kind, "unknown");
});

test("tomorrow is Riga's tomorrow in the form's dd/mm/yyyy, and the form carries every field the browser sends", () => {
  assert.equal(tomorrow(Date.parse("2026-10-28T22:30:00Z")), "30/10/2026", "00:30 in Riga on the 29th → the 30th");
  assert.equal(tomorrow(NOW), "29/10/2026");
  const f = formOf("486290", "T", 200, "Labdien", "29/10/2026");
  assert.deepEqual([...f.keys()], ["__RequestVerificationToken", "IsMoreDetailsRequired", "CostFrom", "CostTo", "Cost", "UpfrontPaymentPart", "AvailableDates", "Message", "JobId"]);
});

function ctxOf(input: Record<string, unknown>): { ctx: StepContext; cleanup: () => void } {
  const out = mkdtempSync(join(tmpdir(), "sc3-bid-"));
  const ctx = { type: "task.leads.bid_send_requested", input, state: {}, config: {}, paths: { cellRoot: CELL_ROOT, cellOut: out, cellRuns: out, instanceRoot: out } } as unknown as StepContext;
  return { ctx, cleanup: () => rmSync(out, { recursive: true, force: true }) };
}

function site(views: string[], post = { status: 302, location: "/job/details/486797?posted=True" }) {
  const calls: { method: string; url: string; form?: URLSearchParams }[] = [];
  const http: Http = {
    async get(url) { calls.push({ method: "GET", url }); return { status: 200, text: views.shift() ?? "" }; },
    async post(url, form) { calls.push({ method: "POST", url, form }); return post; },
  };
  return { http, calls };
}

const outcome = (r: Awaited<ReturnType<typeof send>>) => ((r.output as { emit: { type: string; payload: Record<string, unknown> }[] }).emit[0]!);

test("a bid is posted once with the form's token, and the outcome carries GetaPro's own number", async () => {
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 200, message: "Labdien! Teksts.", title: "SEO speciālists" });
  const { http, calls } = site([fx("view-486797-form.html"), fx("view-486562-bid.html")]);
  const r = await send(ctx, http, NOW);
  const e = outcome(r);
  assert.equal(e.type, "task.leads.bid_sent");
  assert.equal(e.payload["ok"], true);
  assert.equal(e.payload["position"], 13);
  const post = calls.find((c) => c.method === "POST")!;
  assert.equal(post.url, "https://getapro.lv/bid/create");
  assert.equal(post.form!.get("__RequestVerificationToken"), "TEST-TOKEN");
  assert.equal(post.form!.get("Cost"), "200");
  assert.equal(post.form!.get("JobId"), "486797");
  assert.equal(post.form!.get("AvailableDates"), "29/10/2026");
  assert.deepEqual(r.did, { what: "bid", to: "https://getapro.lv/job/details/486797", content: { cost: 200, message: "Labdien! Teksts." } }, "for the receipt");

  // pressed twice: the second press never reaches the site
  const again = site([fx("view-486797-form.html")]);
  const r2 = await send(ctx, again.http, NOW + 1000);
  assert.equal(outcome(r2).payload["ok"], false);
  assert.equal(r2.did, undefined, "nothing was done, so there is nothing to give a receipt for");
  assert.equal(again.calls.length, 0);
  cleanup();
});

test("refusals are answers: placed already, dead session, bad price, too long, not taken — none of them posts", async () => {
  const cases: [Record<string, unknown>, string[], RegExp][] = [
    [{ jobId: "486562", cost: 150, message: "x" }, [fx("view-486562-bid.html")], /already there \(number 13 of 13\)/],
    [{ jobId: "486797", cost: 150, message: "x" }, [fx("view-486797-anon.html")], /cookie is dead/],
    [{ jobId: "486797", cost: 0, message: "x" }, [], /whole number/],
    [{ jobId: "486797", cost: 150, message: "x".repeat(2001) }, [], /2001 characters/],
  ];
  for (const [input, views, why] of cases) {
    const { ctx, cleanup } = ctxOf(input);
    const { http, calls } = site(views);
    const e = outcome(await send(ctx, http, NOW));
    assert.equal(e.payload["ok"], false);
    assert.match(String(e.payload["why"]), why);
    assert.ok(!calls.some((c) => c.method === "POST"));
    cleanup();
  }
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 150, message: "x" });
  const e = outcome(await send(ctx, site([fx("view-486797-form.html")], { status: 200, location: "" }).http, NOW));
  assert.equal(e.payload["ok"], false);
  assert.match(String(e.payload["why"]), /did not take the bid: HTTP 200/);
  cleanup();
});

test("a range goes as «Nepieciešams vairāk informācijas» with CostFrom–CostTo; a fixed price leaves the range at zero (2026-11-03)", () => {
  const r = formOf("488674", "tok", 25000, "Labdien", "04/11/2026", 54000);
  assert.deepEqual([r.get("IsMoreDetailsRequired"), r.get("CostFrom"), r.get("CostTo"), r.get("Cost")], ["true", "25000", "54000", "25000"]);
  const f = formOf("488674", "tok", 360, "Labdien", "04/11/2026");
  assert.deepEqual([f.get("IsMoreDetailsRequired"), f.get("CostFrom"), f.get("CostTo"), f.get("Cost")], ["false", "0", "0", "360"]);
});

/** a run of one message: the engine gives every retry of it the same key, and another press another one */
const runOf = (ctx: StepContext, messageKey: string): StepContext => ({ ...ctx, messageKey });

test("the bid landed and only the look at it failed: that is a success without a number, not a failed bid", async () => {
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 200, message: "Labdien!" });
  const { http, calls } = site([fx("view-486797-form.html")]);
  let gets = 0;
  const flaky: Http = { ...http, async get(url) { if (++gets > 1) throw new Error("socket hang up"); return http.get(url); } };
  const e = outcome(await send(runOf(ctx, "send:1"), flaky, NOW));
  assert.equal(e.payload["ok"], true);
  assert.equal(e.payload["position"], undefined);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
  cleanup();
});

test("the POST landed but its answer was lost: the retry finds its own bid and says so, without a second POST", async () => {
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 200, message: "Labdien!" });
  const first = site([fx("view-486797-form.html")]);
  const cut: Http = { ...first.http, async post() { throw new Error("The operation was aborted due to timeout"); } };
  await assert.rejects(() => send(runOf(ctx, "send:1"), cut, NOW));

  const retry = site([fx("view-486562-bid.html")]);
  const e = outcome(await send(runOf(ctx, "send:1"), retry.http, NOW + 60_000));
  assert.equal(e.payload["ok"], true, String(e.payload["why"]));
  assert.equal(e.payload["position"], 13);
  assert.ok(!retry.calls.some((c) => c.method === "POST"));

  // a NEW press on the same job is still refused — the owner is told the bid is there already
  const pressed = site([fx("view-486562-bid.html")]);
  assert.equal(outcome(await send(runOf(ctx, "send:2"), pressed.http, NOW + 120_000)).payload["ok"], false);
  cleanup();
});

test("a retry after everything was recorded repeats the same outcome under the same key", async () => {
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 200, message: "Labdien!" });
  const key = (r: Awaited<ReturnType<typeof send>>) => (r.output as { emit: { idempotency_key: string }[] }).emit[0]!.idempotency_key;
  const one = await send(runOf(ctx, "send:1"), site([fx("view-486797-form.html"), fx("view-486562-bid.html")]).http, NOW);
  const two = await send(runOf(ctx, "send:1"), site([fx("view-486562-bid.html")]).http, NOW + 60_000);
  assert.equal(outcome(two).payload["ok"], true);
  assert.equal(key(two), key(one), "the wire drops the repeat, so the owner hears it once");
  cleanup();
});

test("a bid somebody else placed is not claimed, even when our first try died before posting", async () => {
  const { ctx, cleanup } = ctxOf({ jobId: "486797", cost: 200, message: "Labdien!" });
  const dead: Http = { async get() { throw new Error("getaddrinfo EAI_AGAIN"); }, async post() { throw new Error("never"); } };
  await assert.rejects(() => send(runOf(ctx, "send:1"), dead, NOW));
  const e = outcome(await send(runOf(ctx, "send:1"), site([fx("view-486562-bid.html")]).http, NOW));
  assert.equal(e.payload["ok"], false);
  assert.match(String(e.payload["why"]), /already there/);
  cleanup();
});
