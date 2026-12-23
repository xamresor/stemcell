// The instance's .env: one file with the secrets and the switches of this machine, for the units and for typed commands.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";

/** One line of it, in a form that systemd and node read alike (tried on both, 2026-12-23). */
export function envLine(name: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" cannot be the name of a variable`);
  if (/[\r\n]/.test(value)) throw new Error(`${name} has more than one line, and .env keeps one line for each`);
  if (/^[\w./:@%+,=-]*$/.test(value)) return `${name}=${value}`;
  if (!value.includes("'")) return `${name}='${value}'`;
  if (!/["\\$`]/.test(value)) return `${name}="${value}"`;
  throw new Error(`${name} has both kinds of quotes in it, and no form of it is read the same everywhere. Make another one`);
}

/** An installed machine keeps its PATH here, for the units. A program that a typed command has found has to be found by them too. */
export function addToPath(file: string, dir: string): void {
  const now = existsSync(file) ? /^PATH=(.*)$/m.exec(readFileSync(file, "utf8"))?.[1] : undefined;
  if (now !== undefined && !now.replace(/^['"]|['"]$/g, "").split(delimiter).includes(dir)) putIntoEnv(file, "PATH", `${now.replace(/^['"]|['"]$/g, "")}${delimiter}${dir}`);
}

/** Every other line stays as the owner wrote it. Only the owner can read the file. */
export function putIntoEnv(file: string, name: string, value: string): void {
  const line = envLine(name, value);
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const at = lines.findIndex((l) => l.startsWith(`${name}=`));
  if (at >= 0) lines[at] = line;
  else lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, line);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o600);
  writeFileSync(file, `${lines.join("\n").trimEnd()}\n`, { mode: 0o600 });
}
