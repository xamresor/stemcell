// step "brief" — redact, keep the text as written under a new version number, hand it to the model.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StepContext, StepResult } from "@stem-cell/cell";
import { redactText, type Redaction } from "./redact.js";

export interface BriefOut {
  sent: number;
  version: number;
  text: string;
  by: string;
  file: string;
  redactions: Redaction[];
  chars: number;
}

export const revisionsDir = (cellOut: string): string => join(cellOut, "revisions");

export function nextVersion(dir: string): number {
  if (!existsSync(dir)) return 1;
  const nums = readdirSync(dir).map((f) => /^(\d+)\.md$/.exec(f)?.[1]).filter((n): n is string => !!n).map(Number);
  return nums.length ? Math.max(...nums) + 1 : 1;
}

export default async function briefStep(ctx: StepContext): Promise<StepResult> {
  const raw = String(ctx.input["text"] ?? "").trim();
  const by = String(ctx.input["by"] ?? ctx.input["from"] ?? "owner");
  const max = Number(ctx.config["maxTextChars"] ?? 20000);
  if (!raw) return { output: { sent: 0, version: 0, text: "", by, file: "", redactions: [], chars: 0 } satisfies BriefOut };
  if (raw.length > max) return { output: null, needsHuman: `the description is ${raw.length} characters and this deployment's maxTextChars is ${max} — split it, or raise the cap; nothing was recorded` };

  const { text, redactions } = redactText(raw);
  const dir = revisionsDir(ctx.paths.cellOut);
  mkdirSync(dir, { recursive: true });
  const version = nextVersion(dir);
  const file = join(dir, `${version}.md`);
  const stamp = new Date(Date.now()).toISOString();
  writeFileSync(file, `---\nversion: ${version}\nby: ${JSON.stringify(by)}\nts: ${JSON.stringify(stamp)}\nredactions: ${JSON.stringify(redactions)}\n---\n\n${text}\n`);
  // the current text, for whoever wants "what does the owner want now" without listing versions
  writeFileSync(join(dir, "current.md"), text);
  return { output: { sent: 1, version, text, by, file, redactions, chars: text.length } satisfies BriefOut, evidence: [file] };
}
