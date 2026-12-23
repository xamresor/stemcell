// Questions to the person at the keyboard. Under `curl … | sh` the standard input is the script itself, so they go
// through the terminal and not through stdin.
import { randomInt } from "node:crypto";
import { openSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { ReadStream, WriteStream } from "node:tty";

export interface Person {
  tell(line: string): void;
  /** An empty answer is the fallback, or "" when there is none. */
  text(question: string, fallback?: string): Promise<string>;
  /** Nothing of it is shown. */
  secret(question: string): Promise<string>;
  yes(question: string, fallback: boolean): Promise<boolean>;
  /** The number of the chosen line. An empty answer is the first one. */
  choose(question: string, options: string[]): Promise<number>;
  leave(): void;
}

/** Letters and digits that nobody mixes up when typing them from a screen. */
export const easyPassword = (): string => Array.from({ length: 16 }, () => "abcdefghjkmnpqrstuvwxyz23456789"[randomInt(31)]).join("");

/** Nobody is there when a script, a timer or a pipe started this. */
export function person(): Person | undefined {
  let [input, output]: [ReadStream?, WriteStream?] = [];
  try {
    [input, output] = [new ReadStream(openSync("/dev/tty", "r")), new WriteStream(openSync("/dev/tty", "w"))];
  } catch {
    return undefined;
  }
  const silence = new Writable({ write: (_c, _e, done) => done() });
  // Ctrl-C and Ctrl-D: whoever leaves in the middle has decided nothing, and nothing is written
  const leaves = (): void => {
    output.write("\n");
    process.exit(130);
  };
  const line = async (question: string, shown: boolean): Promise<string> => {
    // the interface comes first: until it is there, the terminal shows what is typed
    const rl = createInterface({ input, output: shown ? output : silence, terminal: true }).once("SIGINT", leaves).once("close", leaves);
    if (!shown) output.write(question);
    const answer = await rl.question(shown ? question : "");
    rl.off("close", leaves).close();
    if (!shown) output.write("\n");
    return answer.trim();
  };
  const me: Person = {
    tell: (l) => void output.write(`${l}\n`),
    text: async (question, fallback) => (await line(`${question}${fallback ? ` [${fallback}]` : ""}: `, true)) || (fallback ?? ""),
    secret: (question) => line(`${question} (it is not shown): `, false),
    async yes(question, fallback) {
      for (;;) {
        const said = (await line(`${question} [${fallback ? "Y/n" : "y/N"}] `, true)).toLowerCase();
        if (!said) return fallback;
        if (/^(y|yes|д|да|j|ja|jā)$/.test(said)) return true;
        if (/^(n|no|н|нет|nē|ne)$/.test(said)) return false;
      }
    },
    async choose(question, options) {
      output.write(`${question}\n${options.map((o, i) => `  ${i + 1}  ${o}`).join("\n")}\n`);
      for (;;) {
        const said = (await line("number [1]: ", true)) || "1";
        const n = Number(said);
        if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
      }
    },
    leave() {
      input.destroy();
      output.destroy();
    },
  };
  return me;
}
