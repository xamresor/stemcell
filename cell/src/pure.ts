// A function that a model wrote, run with nothing around it but its question.
//
// WHY (2026-12-23). The code of a step is written from old letters (learned.ts), and any of them may hold a sentence meant
// for the model that writes. So what comes out is a stranger's program, however well it answers. It runs in a jail of its
// own without files, network and environment (sandbox.ts), node is told to refuse the same things once more, and what the
// program itself sees is the bare language: no `process`, no `fetch`, no `require`. All that is left to it is a wrong
// answer, and a wrong answer is what the checks beside it look for.
//
// It gets no clock and no chance either: the same question has to get the same answer tomorrow, or the proof of today
// says nothing.
//
// WHICH WAY IT WENT. With every answer comes which parts of the code took part in it (ways.ts). The engine counts that
// itself, and only as long as it does not make the program faster: a hot function that is compiled into its caller is
// counted no more, and then the same letter seems to go one way today and another tomorrow. Hence the two `--no-…`.
import { spawn } from "node:child_process";
import { ProcessFailure, collect, type PureAnswer, type PureCall, type PurePort } from "@stem-cell/medium";
import { pureJail } from "./sandbox.js";

const MAX_MS = 10_000;

/** Longer than this is no answer to a letter. */
const MAX_ANSWER = 1_000_000;

/** Run before the program, in its own world: the same question gets the same answer tomorrow. */
const NO_CLOCK = `(() => {
  const no = (what) => () => { throw new Error("it asks for " + what + ", and the same question has to get the same answer tomorrow"); };
  const { construct } = Reflect;
  const Real = Date;
  const time = no("the time");
  const Date_ = function Date(...at) { return new.target && at.length ? construct(Real, at, new.target) : time(); };
  Date_.prototype = Real.prototype;
  Object.assign(Date_, { UTC: Real.UTC, parse: Real.parse, now: time });
  Real.prototype.constructor = Date_;
  globalThis.Date = Date_;
  Object.defineProperty(Intl, "DateTimeFormat", { get: time });
  if (globalThis.Temporal) Object.defineProperty(Temporal, "Now", { get: time });
  Math.random = no("chance");
  // the engine waits for the end of the program with a promise of this world, and hands it two functions of ours
  Object.freeze(Promise);
  Object.freeze(Promise.prototype);
})()`;

/**
 * Also in its world, and before it: asks the program and keeps the answer as plain text. Nothing but text goes in or out,
 * so nothing of ours can come into its hands, the counting of its ways least of all.
 */
const ASK = `(() => {
  const { parse, stringify } = JSON;
  return (f) => {
    let said;
    return {
      ask(text) {
        said = undefined;
        (async () => {
          try {
            const answer = stringify(await f(parse(text)));
            said = answer === undefined ? '{"failed":"it gave no answer"}' : answer.length > ${MAX_ANSWER} ? '{"failed":"its answer is too long"}' : '{"said":' + answer + "}";
          } catch (e) {
            said = stringify({ failed: String((e && e.message) || e).slice(0, 300) });
          }
        })();
      },
      said: () => said,
    };
  };
})()`;

/** Says "ready" when it runs at all, so that a jail that does not stand is not taken for a bad function. */
const RUNNER = `
import { Session } from "node:inspector";
import vm from "node:vm";
process.stdout.write("ready\\n");
let asked = "";
for await (const d of process.stdin.setEncoding("utf8")) asked += d;
const { source, questions } = JSON.parse(asked);
const session = new Session();
session.connect();
const tell = (what, how) => {
  let answer;
  session.post(what, how, (e, r) => { if (e) throw new Error(e.message); answer = r; });
  return answer;
};
const NAME = "step.mjs";
/** Why it does not even begin. A bad pattern is quoted whole, and what is wrong with it stands at the end: so both ends are told. */
const why = (e) => {
  const text = String((e && e.message) || e);
  const line = new RegExp(NAME + ":([0-9]+)").exec(String(e && e.stack))?.[1];
  return (text.length > 300 ? text.slice(0, 150) + " … " + text.slice(-140) : text) + (line ? " (line " + line + ")" : "");
};
/** which places of the source have run since the last time this was asked */
const ran = () => {
  const map = new Uint8Array(source.length + 1);
  for (const s of tell("Profiler.takePreciseCoverage").result) if (s.url === NAME) for (const f of s.functions) for (const r of f.ranges) map.fill(r.count ? 1 : 0, r.startOffset, r.endOffset);
  return map;
};
const edges = (map) => {
  const at = [];
  for (let i = 0; i < map.length; i++) if (map[i] !== (map[i - 1] ?? 0)) at.push(i);
  return at;
};
let out;
try {
  tell("Profiler.enable");
  tell("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  const world = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(${JSON.stringify(NO_CLOCK)}, world);
  const asker = vm.runInContext(${JSON.stringify(ASK)}, world);
  const code = new vm.SourceTextModule(source, { context: world, identifier: NAME });
  await code.link((what) => { throw new Error("it imports " + what + ", and it runs alone"); });
  await code.evaluate();
  if (typeof code.namespace.default !== "function") throw new Error("its default export is no function");
  const it = asker(code.namespace.default);
  // its tables and names are made once, and have a part in every answer
  const always = ran();
  out = [];
  for (const q of questions) {
    it.ask(JSON.stringify(q));
    // it has no timers and nobody to wait for: what is not there after this will never be
    await new Promise((go) => setImmediate(go));
    const now = ran();
    const answer = JSON.parse(it.said() ?? '{"failed":"it gave no answer"}');
    out.push("said" in answer ? { said: answer.said, ran: edges(now.map((x, i) => x | always[i])) } : answer);
  }
} catch (e) {
  out = questions.map(() => ({ failed: why(e) }));
}
process.stdout.write(JSON.stringify(out), () => process.exit(0));
`;

/** A node that cannot let the counting through its own fence (before 24.12) goes without that fence: the jail stands around both. */
const FENCE = process.allowedNodeEnvironmentFlags.has("--allow-inspector") ? ["--permission", "--allow-inspector"] : [];
const FLAGS = ["--no-warnings", ...FENCE, "--experimental-vm-modules", "--no-opt", "--no-maglev", "--disallow-code-generation-from-strings", "--max-old-space-size=256", "--input-type=module"];

export class JailedFunctions implements PurePort {
  constructor(private readonly o: { maxMs?: number } = {}) {}

  async answer({ source, questions }: PureCall): Promise<PureAnswer[]> {
    const node = process.execPath;
    const child = spawn("bwrap", [...pureJail(node), "--", node, ...FLAGS, "--eval", RUNNER], { stdio: ["pipe", "pipe", "pipe"] });
    const all = (failed: string): PureAnswer[] => questions.map(() => ({ failed }));
    const timeoutMs = this.o.maxMs ?? MAX_MS;
    let said: string, stderr: string;
    try {
      ({ stdout: said, stderr } = await collect(child, { timeoutMs, label: "it", input: JSON.stringify({ source, questions }), most: 20 * MAX_ANSWER }));
    } catch (e) {
      if (e instanceof ProcessFailure && e.started) return all(e.message);
      throw new Error("code that a model wrote is run only in a jail, and there is no bubblewrap on this machine", { cause: e });
    }
    const [ready, answers] = [said.slice(0, 6), said.slice(6)];
    if (ready !== "ready\n") throw new Error(`code that a model wrote is run only in a jail, and the jail does not stand here: ${stderr.trim().split("\n").at(-1) ?? ""}`);
    try {
      const rows = JSON.parse(answers) as PureAnswer[];
      return questions.map((_, i) => rows[i] ?? { failed: "it gave no answer" });
    } catch {
      return all("it ended in the middle");
    }
  }
}
