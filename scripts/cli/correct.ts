// `correct`: the owner tells a worker's model what to do differently. A person's act, like `trust`.
import type { Medium } from "@stem-cell/medium";
import { addCorrection, correctionsFile, forgetCorrection, readCorrections } from "../../cell/src/corrections.js";
import type { Args } from "./args.js";
import { INSTANCE, stepsThatAsk } from "./context.js";

export function correct(_m: Medium, args: Args): number {
  const [name = "", ...words] = args.names;
  const readers = stepsThatAsk(name, 'stem-cell correct <cell> ["what to do differently"] [--forget N]');

  const forget = args.number("forget");
  if (forget !== undefined && words.length) throw new Error("one thing at a time: say a new correction, or --forget an old one");
  if (forget !== undefined) forgetCorrection(INSTANCE, name, forget);
  if (words.length) addCorrection(INSTANCE, name, words.join(" "));

  const { lines, problem } = readCorrections(INSTANCE, name);
  if (problem) {
    console.log(`❌ ${problem}`);
    return 1;
  }
  if (!lines.length) {
    console.log(`${name} has no corrections. Say one: stem-cell correct ${name} "never take work in another city"`);
    return 0;
  }
  lines.forEach((l, i) => console.log(`${i + 1}. ${l}`));
  const how = readers.map((s) => (s.executor === "code" ? `${s.name} (only when it asks the model: the step is code by now)` : s.name));
  console.log(`\nread before every answer of the model, from the next run on, by: ${how.join(", ")}\n${correctionsFile(INSTANCE, name)}`);
  return 0;
}
