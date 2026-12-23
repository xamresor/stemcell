#!/usr/bin/env tsx
// npx tsx examples/github-issue/run.ts [model]   — an issue on GitHub, and its answer after the owner's yes. Without a
// model's name a stand-in answers; with one (sonnet, gpt, …: `stem-cell models find`) it is asked for real.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { told } from "../machine.js";
import { play } from "./story.js";

const work = mkdtempSync(join(tmpdir(), "sc-issue-"));
const [, , model] = process.argv;
let failed = 1;
try {
  failed = told(await play(work, { ...(model ? { model } : {}), show: (line) => console.log(line) }));
} finally {
  if (failed) console.log(`left for a look: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
