// The way out for a worker that has none: it asks through a pipe, and the process that started it does the thing.
//
// WHY (2026-12-23). A worker runs in a jail, without the keys of the outside services. If it started their servers
// itself, the keys would have to be in there with it, and any code it runs could read them. So the call is made outside,
// by the process that started the worker, and what goes through the pipe is a request and an answer. Two more things go
// the same way:
//   · a question to a model. Its tool keeps the owner's login and settings in the home folder, and a worker that can
//     write there can leave a command for the owner's next session. And Codex runs in a jail of its own;
//   · a function that a model wrote (PurePort). It needs a jail too, and most systems build none inside a jail.
//
// One JSON on a line, both ways: {id, call}, {id, run} or {id, ask, of}, and {id, answer} or {id, failure}.
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { ToolFailure, type FailureKind, type ToolAnswer } from "./mcp-client.js";
import { ModelFailure, type ModelCall, type ModelFace, type ModelPort, type ModelResult, type PureAnswer, type PureCall, type PurePort, type ToolCall, type ToolsPort } from "./ports.js";

/** `of`: the name in the list of models, when it is not the machine's own choice. */
type Wish = { call: ToolCall } | { run: PureCall } | { ask: Omit<ModelCall, "signal">; of?: string };

/** What only its own kind of failure can say travels with it: the engine decides by that, and not by the words. */
interface Failure {
  message: string;
  tool?: { kind: FailureKind; retryAfterMs?: number };
  model?: ConstructorParameters<typeof ModelFailure>[1];
}

interface Reply {
  id: number;
  answer?: unknown;
  failure?: Failure;
}

const packed = (e: Error): Failure => ({
  message: e.message,
  ...(e instanceof ToolFailure ? { tool: { kind: e.kind, ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}) } } : {}),
  // an undefined field does not travel, and that is what it means
  ...(e instanceof ModelFailure ? { model: { costUsd: e.costUsd, onPlan: e.onPlan, retryAfterMs: e.retryAfterMs, askPerson: e.askPerson } as NonNullable<Failure["model"]> } : {}),
});

const unpacked = ({ message, tool, model }: Failure): Error => (tool ? new ToolFailure(message, tool.kind, tool.retryAfterMs) : model ? new ModelFailure(message, model) : new Error(message));

function eachLine(pipe: Duplex, take: (message: unknown) => void): void {
  createInterface({ input: pipe, crlfDelay: Infinity })
    .on("line", (line) => {
      try {
        take(JSON.parse(line));
      } catch {
        /* half a line of a process that has just died */
      }
    })
    // a new node hands the pipe's error on to here, and one that nobody listens to ends this process with all its workers
    .on("error", () => {});
}

export interface Outside {
  tools: ToolsPort;
  /** which worker is really asking and what its manifest names: its own word for it counts for nothing */
  who: (c: ToolCall) => ToolCall;
  pure: PurePort;
  /** asks the model of this name, or the machine's own choice. It decides too what the model may read for this worker */
  model: (c: ModelCall, of?: string) => Promise<ModelResult>;
}

/** The side that has the keys. */
export function serveWorker(pipe: Duplex, { tools, who, pure, model }: Outside): void {
  const gone = new AbortController();
  pipe.on("error", () => {}); // the worker has ended
  pipe.once("end", () => gone.abort()).once("close", () => gone.abort());
  const done = async (wish: Wish): Promise<unknown> => {
    if ("run" in wish) return pure.answer(wish.run);
    if ("ask" in wish) return model({ ...wish.ask, signal: gone.signal }, wish.of);
    return tools.call(who(wish.call)).catch((e: unknown) => {
      throw e instanceof ToolFailure ? e : new ToolFailure((e as Error).message, "unknown");
    });
  };
  eachLine(pipe, (m) => {
    const { id, ...wish } = m as { id: number } & Wish;
    const reply = (r: Omit<Reply, "id">): void => void (pipe.writable && pipe.write(`${JSON.stringify({ id, ...r })}\n`));
    void done(wish as Wish).then(
      (answer) => reply({ answer }),
      (e: unknown) => reply({ failure: packed(e as Error) }),
    );
  });
}

/** `sent`: nobody knows what came of it. Otherwise it never left, and nothing came of it. */
type Lost = (sent: boolean) => Error;

const lostCall: Lost = (sent) =>
  sent ? new ToolFailure("the process that makes the calls has ended in the middle of this one", "unknown") : new ToolFailure("the process that makes the calls is not there any more", "closed");

/** The worker's side. */
export class WayOut implements ToolsPort, PurePort {
  private readonly waiting = new Map<number, { answer(a: unknown): void; fail(e: Error): void; lost: Lost }>();
  private next = 1;
  private gone = false;

  constructor(private readonly pipe: Duplex & { ref?(): unknown; unref?(): unknown }) {
    pipe.on("error", () => {});
    const over = (): void => {
      this.gone = true;
      for (const w of this.waiting.values()) w.fail(w.lost(true));
      this.waiting.clear();
    };
    pipe.once("end", over).once("close", over);
    eachLine(pipe, (m) => {
      const { id, answer, failure } = m as Reply;
      const w = this.waiting.get(id);
      this.waiting.delete(id);
      this.hold();
      if (failure) w?.fail(unpacked(failure));
      else w?.answer(answer);
    });
    this.hold();
  }

  /** The pipe keeps this process alive as long as somebody waits for an answer, and not a moment longer. */
  private hold(): void {
    if (this.waiting.size) this.pipe.ref?.();
    else this.pipe.unref?.();
  }

  private send<T>(wish: Wish, lost: Lost = lostCall): Promise<T> {
    if (this.gone) return Promise.reject(lost(false));
    const id = this.next++;
    return new Promise((answer, fail) => {
      this.waiting.set(id, { answer: (a) => answer(a as T), fail, lost });
      this.hold();
      this.pipe.write(`${JSON.stringify({ id, ...wish })}\n`);
    });
  }

  call(call: ToolCall): Promise<ToolAnswer> {
    return this.send({ call });
  }

  answer(run: PureCall): Promise<PureAnswer[]> {
    return this.send({ run });
  }

  /** A model that is asked outside. `face`: what has to be known of it before the first question. */
  model(face: ModelFace, of?: string): ModelPort {
    // what was asked and not heard costs what nobody knows, unless a subscription pays for it
    const lost: Lost = (sent) => new ModelFailure(`the process that asks the model ${sent ? "has ended in the middle of this question" : "is not there any more"}`, { ...(sent && !face.onPlan ? {} : { costUsd: 0 }), ...(face.onPlan ? { onPlan: true } : {}) });
    return { ...face, call: ({ signal: _outside, ...ask }) => this.send({ ask, ...(of !== undefined ? { of } : {}) }, lost) };
  }
}
