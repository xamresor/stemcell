// One way to run another program and collect what it says.
//
// The two model adapters and the worker protocol each had their own copy of this, with the same two faults
// (found 2026-12-22):
//   · output was turned into text chunk by chunk. A Russian or Latvian letter is two bytes, and when a chunk
//     ended between them the letter became "��" — in a letter to a client, silently. The streams decode now,
//     and they hold an unfinished character until the rest of it arrives;
//   · a program that died before reading its input raised EPIPE on a stream nobody listened to, and that
//     took the whole cell process down with it instead of failing one step.
import type { ChildProcess } from "node:child_process";

export interface Collected {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface CollectOptions {
  /** hard wall-clock ceiling; the program is killed and the call fails */
  timeoutMs: number;
  /** what to call this program in an error */
  label: string;
  /** written to its stdin, which is then closed */
  input?: string;
  /** more characters than this on its stdout, and it is killed: for a program that nobody trusts */
  most?: number;
  /** nobody waits for it any more: it is killed */
  signal?: AbortSignal;
  /**
   * It was started with `detached`, so that a Ctrl-C in the terminal does not reach it: an answer that is being paid for
   * is waited for. Then it is ended here, together with what it has started itself, and also when this process ends.
   */
  whole?: boolean;
}

/** Whether the program ever ran is the difference between "nothing happened" and "nobody knows what happened". */
export class ProcessFailure extends Error {
  constructor(
    message: string,
    readonly started: boolean,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ProcessFailure";
  }
}

export function collect(child: ChildProcess, o: CollectOptions): Promise<Collected> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const kill = (): void => {
      try {
        if (o.whole && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* it is gone already */
      }
    };
    if (o.whole) {
      process.once("exit", kill);
      child.once("close", () => process.removeListener("exit", kill)).once("error", () => process.removeListener("exit", kill));
    }
    const giveUp = (why: string): void => {
      clearTimeout(timer);
      kill();
      reject(new ProcessFailure(`${o.label} ${why}`, true));
    };
    const timer = setTimeout(() => giveUp(`timed out after ${o.timeoutMs} ms`), o.timeoutMs);
    const nobodyWaits = (): void => giveUp("was ended: nobody waits for it any more");
    if (o.signal?.aborted) nobodyWaits();
    o.signal?.addEventListener("abort", nobodyWaits, { once: true });
    child.once("close", () => o.signal?.removeEventListener("abort", nobodyWaits));

    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      if (o.most === undefined || stdout.length <= o.most) return;
      child.stdout?.removeAllListeners("data").resume();
      giveUp(`said more than ${o.most} characters`);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new ProcessFailure(`${o.label} could not be started: ${e.message}`, false, (e as NodeJS.ErrnoException).code ?? "ENOENT"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });

    if (o.input !== undefined) {
      // Not reading its input is the program's choice; its exit code and its stderr say how that went.
      child.stdin?.on("error", () => {});
      child.stdin?.end(o.input);
    }
  });
}
