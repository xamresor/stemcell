// doc-search wraps the qmd CLI. The health parser and the render honesty rule are pure and
// tested directly; the live search is exercised by a smoke test only if the "kb" collection is
// present (so the suite stays green on a machine without a built index).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderDocs } from "../steps/view.js";
import { search, health } from "../steps/query.js";

test("honesty: render is read-only and never uses innerHTML", () => {
  const html = renderDocs({ collection: "kb", exists: true, files: 46, updated: "6m ago" }, {});
  assert.ok(html.includes("const S ="));
  assert.ok(!/\.innerHTML\s*=/.test(html), "data goes through textContent, not innerHTML");
  // relative, not absolute: the organism has one door and this page is mounted under /cell/doc-search/
  assert.ok(html.includes('fetch("search?q="'), "wires the search endpoint");
  assert.ok(html.includes('fetch("get?file="'), "wires the reader endpoint");
  assert.ok(!html.includes("127.0.0.1"), "no page carries a host or a port");
});

test("render reflects a missing collection honestly", () => {
  const html = renderDocs({ collection: "kb", exists: false }, {});
  assert.ok(html.includes("коллекция не собрана"));
});

test("search: an empty query returns no hits without shelling out", async () => {
  const r = await search("", "kb", "fast", 10, 5000);
  assert.equal(r.ok, true);
  assert.deepEqual(r.hits, []);
});

// live smoke — only runs where the KB is actually built; skipped otherwise so CI stays green.
// the checkout moved in 2026-07 (one folder to another); the config is the truth, and the
// smoke test reads it rather than hard-coding a path that was already stale here
const KB_ROOT = (JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8")) as { kbRoot: string }).kbRoot;
test("live: kb collection answers a search (smoke)", async (t) => {
  const h = await health("kb", 8000, KB_ROOT);
  if (!h.exists) return t.skip("kb collection not built on this machine");
  const r = await search("cell anatomy", "kb", "fast", 5, 30000, KB_ROOT);
  assert.equal(r.ok, true);
  assert.ok(r.hits.length > 0, "a real query returns hits");
  assert.ok(r.hits[0]!.file.includes("qmd://kb/"), "hits carry a qmd file ref");
});

test("the page reads the answer that `draw` writes: a good search is no error, and a bad one says why", async () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(renderDocs({ collection: "kb", exists: true }, {}))![1]!;
  const shown = async (answer: object): Promise<string> => {
    const said: string[] = [];
    const node = (): Record<string, unknown> => ({ appendChild: () => {}, setAttribute: () => {}, addEventListener: () => {}, set textContent(t: string) { said.push(t); }, value: "fast" });
    const page = new Map<string, Record<string, unknown>>();
    const document = { createElement: node, createTextNode: (t: string) => t, getElementById: (id: string) => page.get(id) ?? (page.set(id, node()), page.get(id)!) };
    const fetched = async () => ({ json: async () => answer });
    new Function("document", "fetch", "location", script)(document, fetched, { search: "" });
    page.get("q")!["value"] = "x";
    await (page.get("go")!["onclick"] as () => Promise<void>)();
    return said.join("|");
  };
  const good = await shown({ q: "x", mode: "fast", hits: [{ file: "a.md", title: "Found it" }] });
  assert.match(good, /Found it/);
  assert.doesNotMatch(good, /ошибка/);
  assert.match(await shown({ q: "x", mode: "fast", hits: [], error: "no such index" }), /ошибка: no such index/);
});
