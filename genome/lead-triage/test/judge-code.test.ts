// The code path of "judge": the prompt's rules as word lists. What is worth asserting is that each rule of
// the prompt has its answer, in the order the prompt gives them, and that silence is "drop, unclear".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseManifest } from "@stem-cell/cell";
import judgeCode, { judgeListing } from "../steps/judge-code.js";
import { parseVerdicts } from "../steps/verdicts.js";

const l = (id: string, title: string, text = "") => ({ id, title, text });

test("a whole product is kept, however big, in each of the three languages", () => {
  assert.equal(judgeListing(l("1", "Fitnesa kluba mobilā lietotne ar abonementiem un maksājumiem", "iOS un Android")).fit, "keep");
  assert.equal(judgeListing(l("2", "Нужен интернет-магазин одежды", "каталог, оплата, доставка")).fit, "keep");
  assert.equal(judgeListing(l("3", "Company website redesign", "10 pages, contact form")).fit, "keep");
});

test("backend, integration and automation work is kept; proofreading too", () => {
  assert.equal(judgeListing(l("4", "Laravel API integrācija ar grāmatvedības sistēmu", "REST")).fit, "keep");
  assert.equal(judgeListing(l("5", "Вычитка и корректура текста книги", "120 страниц")).fit, "keep");
});

test("another profession, an internship, a foreign stack with no product, and silence are dropped", () => {
  assert.equal(judgeListing(l("6", "Datora remonts mājās", "nestartējas Windows")).fit, "drop");
  assert.equal(judgeListing(l("7", "SMM speciālists Instagram kontam", "ieraksti 3x nedēļā")).fit, "drop");
  assert.equal(judgeListing(l("8", "Senior .NET developer", "C# team, hybrid")).fit, "drop");
  assert.equal(judgeListing(l("9", "Vajag palīdzību", "")).fit, "drop");
  assert.match(judgeListing(l("9", "Vajag palīdzību", "")).why, /unclear/);
});

test("a product order wins over a stack word: an Android app is a product, not a vacancy", () => {
  assert.equal(judgeListing(l("10", "Java/Kotlin Android aplikācija restorānam", "pasūtījumi un maksājumi")).fit, "keep");
});

test("the step answers every listing the brief sent, in the model's own format, so promotion changes nothing downstream", async () => {
  const r = await judgeCode({ state: { brief: { sent: [{ id: "a", title: "PHP backend", text: "API", source: "x", url: "" }, { id: "b", title: "SMM", text: "posts for instagram", source: "x", url: "" }] } } } as never);
  const text = (r.output as { text: string }).text;
  const { verdicts, problems } = parseVerdicts(text, ["a", "b"]);
  assert.deepEqual(problems, [], "the verify step reads the code path exactly as it reads the model");
  assert.deepEqual(verdicts.map((v) => `${v.id}:${v.fit}`), ["a:keep", "b:drop"]);
});

test("the manifest: judge runs in the shadow — the model decides, the code is compared on `fit` by id", () => {
  const m = parseManifest(readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "cell.toml"), "utf8"));
  const judge = m.steps.find((s) => s.name === "judge")!;
  assert.equal(judge.executor, "shadow");
  assert.equal(judge.module, "steps/judge-code.ts");
  assert.deepEqual({ ...judge.compare, equal: [...(judge.compare?.equal ?? [])] }, { format: "jsonl", key: "id", equal: ["fit"], dear: ["keep"] });
});
