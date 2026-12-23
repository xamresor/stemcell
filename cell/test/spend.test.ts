// The words a page shows for money. A page cannot import the engine, so the views hand it these words ready.
import test from "node:test";
import assert from "node:assert/strict";
import { addSpend, priceText, usd } from "../src/spend.js";

test("a price in words: named, unknown, paid by a subscription, or no model at all", () => {
  assert.equal(priceText({ costUsd: 0.0214 }), "$0.021");
  assert.equal(priceText({ costUsd: 0.2 }), "$0.20");
  assert.equal(priceText({ costUsd: 12.5 }), "$12.50");
  assert.equal(priceText({ costUsd: 0.00042 }), "$0.00042", "a tenth of a cent is not nothing");
  assert.equal(priceText({ costUsd: 0, countedUsd: 0.5 }), "price unknown, $0.50 counted");
  assert.equal(priceText({ costUsd: 0.02, countedUsd: 0.5 }), "$0.02 + price unknown, $0.50 counted");
  assert.equal(priceText({ costUsd: 0, onPlan: true }), "on plan");
  assert.equal(priceText({ costUsd: 0.3, onPlan: true }), "$0.30", "what was paid in dollars is not hidden by the plan");
  assert.equal(priceText({ costUsd: 0 }), "", "nothing was asked, so there is nothing to say");
  assert.equal(priceText({ costUsd: 0, tokens: { input: 9, output: 2 } }), "$0.00", "a model of one's own answered, and it is free");
  assert.equal(usd(1), "$1.00");
});

test("a sum keeps what is unknown apart from what was named", () => {
  const sum = [{ costUsd: 0.1 }, { countedUsd: 0.5 }, { costUsd: 0, onPlan: true, tokens: { input: 10, cachedInput: 4, output: 1 } }, { tokens: { input: 1, output: 1 } }].reduce(addSpend, { costUsd: 0 });
  assert.deepEqual(sum, { costUsd: 0.1, countedUsd: 0.5, onPlan: true, tokens: { input: 11, cachedInput: 4, output: 2 } });
  assert.deepEqual(addSpend({}, {}), {});
});
