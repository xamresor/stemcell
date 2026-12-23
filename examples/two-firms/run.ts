#!/usr/bin/env tsx
// npx tsx examples/two-firms/run.ts   — a bakery and a mill on this computer, two machines that know each other's key.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { told } from "../machine.js";
import { play } from "./story.js";

const work = mkdtempSync(join(tmpdir(), "sc-firms-"));
let failed = 1;
try {
  failed = told(await play(work, (line) => console.log(line)));
} finally {
  if (failed) console.log(`left for a look: ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
