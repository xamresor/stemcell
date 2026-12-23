// The machine's list of models: one way to connect any of them, and names the owner can use everywhere (2026-12-23).
import test from "node:test";
import assert from "node:assert/strict";
import { ModelList, parseModels } from "../src/index.js";

const LIST = {
  default: "sonnet",
  models: {
    sonnet: { via: "claude", model: "sonnet" },
    gpt: { via: "codex", price: "input=1.25 output=10" },
    "qwen3:4b": { via: "ollama", model: "qwen3:4b" },
    router: { via: "openai", url: "https://openrouter.ai/api/v1", model: "maker/model", key_env: "OPENROUTER_API_KEY" },
    lm: { via: "openai", url: "http://localhost:1234/v1", model: "local", price: "free" },
  },
};

test("every entry becomes a port of the kind it names, made once", () => {
  const list = new ModelList(parseModels(LIST, "models.json"));
  assert.deepEqual(list.names(), ["sonnet", "gpt", "qwen3:4b", "router", "lm"]);
  assert.equal(list.default, "sonnet");
  assert.deepEqual(list.names().map((n) => [list.port(n)!.name, list.port(n)!.provider, list.port(n)!.own ?? false]), [
    ["cli:claude:sonnet", "anthropic", false],
    ["cli:codex", "openai", false],
    ["ollama:qwen3:4b", "ollama", true],
    ["openrouter.ai:maker/model", "openrouter", false],
    ["localhost:1234:local", "localhost:1234", true],
  ]);
  assert.equal(list.port("sonnet"), list.port("sonnet"));
  assert.equal(list.port("opus"), undefined);
});

test("an empty machine has an empty list, and no default means nobody asked to spend anything", () => {
  const list = new ModelList(parseModels({}, "models.json"));
  assert.deepEqual([list.names(), list.default], [[], undefined]);
});

test("a mistake in the file is said with the place and the way out", () => {
  const one = (entry: unknown, more: Record<string, unknown> = {}): (() => unknown) => () => parseModels({ models: { m: entry }, ...more }, "models.json");
  assert.throws(one({ via: "gemini" }), /models\.json: m: via.*claude, codex, ollama, openai/);
  assert.throws(one({ via: "claude", modle: "opus" }), /m: "modle" is not known/);
  assert.throws(one({ via: "openai", model: "x" }), /m: url/);
  assert.throws(one({ via: "openai", url: "https://a.example/v1" }), /m: model/);
  assert.throws(one({ via: "openai", url: "https://a.example/v1", model: "x", key: "sk-1234567890" }), /m: .*key_env.*\.env/);
  assert.throws(one({ via: "openai", url: "https://a.example/v1", model: "x", key_env: "sk-abcdefghijklmnopqrstuvwxyz" }), /m: key_env.*name of the variable/);
  assert.throws(one({ via: "openai", url: "https://a.example/v1", model: "x", key_env: "ROUTER" }), /m: key_env.*KEY/);
  assert.throws(one({ via: "claude", price: "input=1 output=2" }), /m: "price"/, "the CLI names its own price");
  assert.throws(one({ via: "openai", url: "https://a.example/v1", model: "x", price: "cheap" }), /m: price.*cheap/);
  assert.throws(one({ via: "claude" }, { default: "opus" }), /default.*opus/);
  assert.throws(() => parseModels({ models: { "a b": { via: "claude" } } }, "models.json"), /a b/);
  assert.throws(() => parseModels([], "models.json"), /models\.json/);
});
