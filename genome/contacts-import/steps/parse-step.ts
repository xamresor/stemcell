// step "parse" — open ONE file inside the import folder, and only there; turn it into rows.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { rowsFrom, type Row } from "./csv.js";

export interface ParseOut { file: string; rows: Row[]; skipped: { line: number; why: string }[]; columns: string[]; dataDir: string; source: string }

export default async function parseStep(ctx: StepContext): Promise<StepResult> {
  const cfg = ctx.config;
  const declared = String(cfg["dataDir"] ?? "").trim();
  if (!declared) return { output: null, needsHuman: "this instance has not said where the картотека lives: set `dataDir` in out/config/cells/contacts-import.json" };
  const dataDir = isAbsolute(declared) ? declared : join(ctx.paths.cellRoot, declared);
  const importDir = resolve(dataDir, String(cfg["importDir"] ?? "import"));

  const asked = String(ctx.input["file"] ?? "").trim();
  if (!asked) return { output: null, needsHuman: "an import needs a file: which file in the import folder?" };
  // A relative name is inside the import folder; an absolute path must resolve inside it too. Anything else
  // is refused unread — a step that opens whatever path it is handed is invariant 10 broken.
  const file = resolve(importDir, asked);
  const rel = relative(importDir, file);
  if (rel.startsWith("..") || isAbsolute(rel)) return { output: null, needsHuman: `refused: ${asked} is outside the import folder (${importDir})` };
  if (!existsSync(file)) return { output: null, needsHuman: `no such file in the import folder: ${rel}` };

  const order = cfg["dateOrder"] ?? "dmy";
  if (order !== "dmy" && order !== "mdy") return { output: null, needsHuman: `dateOrder is "${String(order)}" — it must be "dmy" or "mdy"` };
  const parsed = rowsFrom(readFileSync(file, "utf8"), order);
  if ("error" in parsed) return { output: null, needsHuman: `${rel}: ${parsed.error}` };
  const max = Number(cfg["maxRows"] ?? 5000);
  if (parsed.rows.length > max) return { output: null, needsHuman: `${rel} has ${parsed.rows.length} rows and this deployment's maxRows is ${max} — split the file or raise the cap; nothing was imported` };

  return { output: { file, rows: parsed.rows, skipped: parsed.skipped, columns: parsed.columns, dataDir, source: `import:${rel}` } satisfies ParseOut };
}
