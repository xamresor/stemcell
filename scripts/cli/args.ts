// Arguments, read once and strictly.
//
// They used to be looked up by hand wherever they were needed, and `pump --max 1 crm-view` took `--max` for
// the worker's name, found it was an option, and ran EVERY worker (found 2026-12-22). Now an option nobody
// declared is an error, and so is a name nobody asked for.
import { parseArgs, type ParseArgsConfig } from "node:util";

export type Options = NonNullable<ParseArgsConfig["options"]>;

export interface Args {
  names: string[];
  text(option: string): string | undefined;
  number(option: string): number | undefined;
  has(option: string): boolean;
  /** an option that may be given several times */
  list(option: string): string[];
}

/** Every command takes it, before or after its own arguments. */
const COMMON: Options = { instance: { type: "string" } };

export function readArgs(argv: string[], options: Options = {}, maxNames = 0): Args {
  const { values, positionals } = parseArgs({ args: argv, options: { ...COMMON, ...options }, allowPositionals: true, strict: true });
  if (positionals.length > maxNames) throw new Error(`unexpected argument: ${positionals.slice(maxNames).join(" ")}`);
  const text = (option: string): string | undefined => {
    const v = values[option];
    return typeof v === "string" ? v : undefined;
  };
  return {
    names: positionals,
    text,
    number(option) {
      const raw = text(option);
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!raw.trim() || !Number.isFinite(n) || n < 0) throw new Error(`--${option} must be a number, got "${raw}"`);
      return n;
    },
    has: (option) => values[option] === true,
    list(option) {
      const v = values[option];
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    },
  };
}

/** The instance has to be known before any command is: the stores and the workers are found in it. */
export function instanceFlag(argv: string[]): string | undefined {
  const i = argv.findIndex((a) => a === "--instance" || a.startsWith("--instance="));
  if (i < 0) return undefined;
  return argv[i] === "--instance" ? argv[i + 1] : argv[i]!.slice("--instance=".length);
}
