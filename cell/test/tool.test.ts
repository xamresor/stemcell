// A step that is one call to an outside service (2026-12-23). The way there and the key are the machine's
// (medium/src/connections.ts); the worker names the tool and what to say. So no worker brings its own way to the post.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryProgress, ToolFailure, type ToolAnswer, type ToolCall, type ToolsPort } from "@stem-cell/medium";
import { checkCell } from "../src/health.js";
import { parseManifest } from "../src/manifest.js";
import { humanInbox } from "../src/projections.js";
import { code, organism, type Organism } from "./fixture.js";

const MINUTE = 60_000;

const worker = (steps: string, o: { effects?: string; needs?: string; type?: string } = {}): string => `
name = "poster"
domain = "demo"
workflow = "post"
consumes = ["task.demo.asked"]
produces = ["task.demo.posted"]
needs = ["delivery", "journal", "clock"${o.needs ?? ', "tools"'}]
effects = [${o.effects ?? '"external.send"'}]
${steps}`;

const SEND = `
[[steps]]
name = "send"
executor = "tool"
server = "post"
tool = "send"
args = { to = "{{input.to}}", text = "Hello, {{input.name}}!", urgent = "{{input.urgent}}", copy = "{{input.copy?}}", via = { place = "{{config.place}}", tags = ["demo", "{{input.name}}"] } }
once = true
`;
const LOOK = `
[[steps]]
name = "look"
executor = "tool"
server = "post"
tool = "find"
args = "{{input}}"
once = false
`;
const ASK = { to: "anna", name: "Anna", urgent: true };
const GRANT = { grants: ["external.send" as const] };

type Post = ToolsPort & { calls: ToolCall[] };
/** An outside service that is a function, and remembers what it was asked. */
function post(answer: (c: ToolCall, n: number) => ToolAnswer | Promise<ToolAnswer>, whyNot: (c: ToolCall) => string | undefined = () => undefined): Post {
  const calls: ToolCall[] = [];
  const call = async (c: ToolCall): Promise<ToolAnswer> => {
    const no = whyNot(c);
    if (no !== undefined) throw new ToolFailure(no, "forbidden");
    calls.push(c);
    return answer(c, calls.length);
  };
  return { calls, call };
}

function poster(o: Organism, tools: ToolsPort, progress = new MemoryProgress(o.medium.clock)) {
  return o.open("poster", { tools, progress }, GRANT);
}
/** Lets time go by, a minute at a time, and gives back every receipt that was not a "later". */
async function minutes(o: Organism, cell: Awaited<ReturnType<typeof poster>>, n: number) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(...(await cell.pump(10)).filter((r) => !r.deferred));
    o.medium.clock.advance(MINUTE);
  }
  return out;
}

test("a step names a tool, and what comes back is there for the next step", async () => {
  const o = organism();
  o.write("poster", worker(SEND + code("tell")), { "steps/tell.mjs": "export default async (ctx) => ({ output: { got: ctx.state.send } });" }, { place: "Riga" });
  const service = post(() => ({ text: "sent", data: { id: 7 } }));
  const cell = await poster(o, service);
  o.ask(cell, "a", ASK);
  const [r] = await cell.pump();
  assert.equal(r!.status, "ok");
  assert.deepEqual(service.calls, [
    { cell: "poster", server: "post", tool: "send", named: true, args: { to: "anna", text: "Hello, Anna!", urgent: true, via: { place: "Riga", tags: ["demo", "Anna"] } } },
  ]);
  assert.ok(r!.trust!.reasons.includes("tool:post/send"), "what a service says is not the owner's word");
  assert.equal(r!.trust!.level, "low");
  o.cleanup();
});

test("a step may hand a whole object on, and may leave to its settings which tool it is", async () => {
  const o = organism();
  o.write("poster", worker(LOOK.replace('server = "post"', 'server = "{{config.server}}"')), {}, { server: "letters" });
  const service = post(() => ({ text: "" }));
  const cell = await poster(o, service);
  o.ask(cell, "a", { q: "invoice", most: 5 });
  await cell.pump();
  assert.deepEqual(service.calls, [{ cell: "poster", server: "letters", tool: "find", named: false, args: { q: "invoice", most: 5 } }], "and then the manifest alone does not name it");
  o.cleanup();
});

test("a service that cannot be reached makes the work wait, and the letter goes out once when it is back", async () => {
  const o = organism();
  o.write("poster", worker(SEND), {}, { place: "Riga" });
  let there = false;
  const service = post(() => {
    if (!there) throw new ToolFailure("post: the program could not be started", "closed");
    return { text: "sent" };
  });
  const cell = await poster(o, service);
  for (const key of ["a", "b"]) o.ask(cell, key, ASK);
  assert.deepEqual(await minutes(o, cell, 120), []);
  assert.ok(service.calls.length >= 7 && service.calls.length <= 9, `one try in fifteen minutes, not ${service.calls.length} in two hours`);
  const [question, ...more] = humanInbox(o.medium.journal);
  assert.deepEqual([question!.cell, question!.step, more.length], ["connection", "post", 0], "told once, and about the service");
  assert.match(question!.note!, /could not be started.*goes on by itself/s);

  there = true;
  const tried = service.calls.length;
  assert.deepEqual((await minutes(o, cell, 20)).map((r) => r.status), ["ok", "ok"]);
  assert.equal(service.calls.length, tried + 2);
  assert.deepEqual(humanInbox(o.medium.journal), [], "and the question closes itself");
  o.cleanup();
});

test("a tool that nobody allowed is not called: the owner is told the command, and other workers go on", async () => {
  const o = organism();
  o.write("poster", worker(SEND), {}, { place: "Riga" });
  let allowed = false;
  const service = post(() => ({ text: "sent" }), ({ cell }) => (allowed || cell !== "poster" ? undefined : "poster may not call send. To allow it: stem-cell connect allow post send --worker poster"));
  const cell = await poster(o, service);
  o.ask(cell, "a", ASK);
  assert.deepEqual(await minutes(o, cell, 60), []);
  assert.equal(service.calls.length, 0);
  assert.match(humanInbox(o.medium.journal).map((i) => i.note).join(), /connect allow post send --worker poster/);

  o.write("other", worker(SEND).replaceAll("poster", "other"), {}, { place: "Riga" });
  const other = await o.open("other", { tools: service }, GRANT);
  o.ask(other, "b", ASK);
  assert.equal((await other.pump())[0]!.status, "ok");

  allowed = true;
  assert.deepEqual((await minutes(o, cell, 20)).map((r) => r.status), ["ok"]);
  assert.deepEqual(humanInbox(o.medium.journal), []);
  o.cleanup();
});

test("no answer to a letter: nobody knows whether it went, so a person looks and nothing is sent again", async () => {
  const o = organism();
  o.write("poster", worker(SEND), {}, { place: "Riga" });
  const service = post(() => {
    throw new ToolFailure("post: no answer in 120 s", "unknown");
  });
  const cell = await poster(o, service);
  o.ask(cell, "a", ASK);
  assert.deepEqual((await minutes(o, cell, 60)).map((r) => r.status), ["needs_human"]);
  assert.equal(service.calls.length, 1);
  assert.match(humanInbox(o.medium.journal)[0]!.note!, /"send" acts outside.*no answer in 120 s.*look whether it happened/s);
  o.cleanup();
});

test("no answer to a question: it is asked again", async () => {
  const o = organism();
  o.write("poster", worker(LOOK));
  const service = post((_c, n) => {
    if (n === 1) throw new ToolFailure("post: the line broke", "unknown");
    return n === 2 ? { text: "busy", isError: true } : { text: "three letters" };
  });
  const cell = await poster(o, service);
  o.ask(cell, "a", { q: "x" });
  assert.deepEqual((await minutes(o, cell, 60)).map((r) => [r.status, r.error]), [["failed", "post: the line broke"], ["failed", '"post" says that find did not work: busy'], ["ok", undefined]]);
  o.cleanup();
});

test("a service that says no is quoted to a person, and asked no more", async () => {
  const o = organism();
  o.write("poster", worker(SEND), {}, { place: "Riga" });
  const said: ((n: number) => ToolAnswer)[] = [
    () => { throw new ToolFailure("post: no such address (-32602)", "refused"); },
    () => ({ text: "the mailbox is full", isError: true }),
  ];
  const service = post((_c, n) => said[n - 1]!(n));
  const cell = await poster(o, service);
  for (const key of ["a", "b"]) o.ask(cell, key, ASK);
  const done = await minutes(o, cell, 60);
  assert.deepEqual(done.map((r) => r.status), ["needs_human", "needs_human"]);
  assert.match(done[0]!.error!, /was not done.*no such address/);
  assert.match(done[1]!.error!, /the mailbox is full.*look whether/);
  o.cleanup();
});

test("a blank in what it would say goes to a person before anything is said", async () => {
  const o = organism();
  o.write("poster", worker(SEND), {}, { place: "Riga" });
  const service = post(() => ({ text: "sent" }));
  const cell = await poster(o, service);
  o.ask(cell, "a", { to: "anna", urgent: false });
  const [r] = await cell.pump();
  assert.equal(r!.status, "needs_human");
  assert.match(r!.error!, /input\.name.*\{\{input\.name\?\}\}/s);
  assert.equal(service.calls.length, 0);
  o.cleanup();
});

test("a look at a page calls nobody", async () => {
  const o = organism();
  o.write("poster", worker(LOOK));
  const service = post(() => ({ text: "" }));
  const cell = await poster(o, service);
  const r = await cell.render({}, "look");
  assert.equal(r.status, "refused");
  assert.match(r.error!, /"look" calls an outside service, and a look at a page may not/);
  assert.equal(service.calls.length, 0);
  o.cleanup();
});

test("health says what is not allowed before anything is sent", async () => {
  const manifest = parseManifest(worker(SEND + LOOK));
  const paths = { cellRoot: "/", cellOut: "/", cellRuns: "/", instanceRoot: "/" };
  const tools = { whyNot: ({ tool, named }: Omit<ToolCall, "args">) => (tool === "send" ? `send is not allowed, named: ${named}` : undefined) };
  const { probes } = await checkCell({ manifest, config: {}, paths, enabled: true, ...GRANT, tools });
  assert.deepEqual(probes.filter((p) => p.label.startsWith("tool ")), [{ label: "tool post/send", ok: false, detail: "send is not allowed, named: true" }, { label: "tool post/find", ok: true }]);
});

test("a manifest says what the call does, or it is not a manifest", () => {
  const no = (toml: string, why: RegExp): void => assert.throws(() => parseManifest(toml), why);
  no(worker(SEND.replace("once = true", "")), /steps\.send: once must be said.*once = true.*once = false/s);
  no(worker(SEND, { effects: "" }), /steps\.send:.*effects/);
  no(worker(SEND, { needs: "" }), /"tools" in needs/);
  no(worker(SEND.replace('server = "post"', "")), /steps\.send:.*server/);
  no(worker(SEND.replace("once = true", 'once = true\nprompt = "p"')), /steps\.send: a tool step has no prompt/);
  no(worker(SEND.replace(/args = .*/, "args = 5")), /args/);
  no(worker(code("tell", 'server = "post"')), /steps\.tell: server.*executor "tool"/);
  assert.doesNotThrow(() => parseManifest(worker(LOOK, { effects: "" })), "a look has no effect to declare");
});
