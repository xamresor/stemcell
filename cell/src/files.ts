// files_to — the model RETURNS files in its answer, and layer 2 writes them.
//
// WHY (2026-12-17). Four cells told the model "WRITE these files into …" and relied on the agent CLI having
// a write tool. It never had one under either adapter, and since this date a model step has no tools at all
// unless it declares read tools — deliberately: a step that reads a stranger's mail must not have hands.
// What a model produces is its ANSWER. So files travel in the answer, as blocks:
//
//   === file: description.md ===
//   …content…
//   === end ===
//
// and the engine writes them, after the one check that matters: every path stays inside the folder the step
// declared (`files_to`), and that folder stays inside what the cell may write — its own output, or the
// organism's genome/ for a cell that declared `territory.write`. The folder is checked too, not only the
// file names, because it is built from the message (`{{input.id}}`), and a message is somebody else's text.
import { accessSync, constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export interface AnswerFile {
  path: string;
  content: string;
}

const BLOCK = /^=== file: (.+?) ===[ \t]*\n([\s\S]*?)^=== end ===[ \t]*$/gm;
const MAX_FILES = 60;
const MAX_BYTES = 1024 * 1024;

export function parseFileBlocks(answer: string): { files: AnswerFile[]; rest: string } {
  const files: AnswerFile[] = [];
  const rest = answer.replace(BLOCK, (_whole, path: string, content: string) => {
    files.push({ path: path.trim(), content });
    return "";
  });
  return { files, rest: rest.replace(/\n{3,}/g, "\n\n").trim() };
}

const inside = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** The folder for the files, or an error that says why it cannot be one. Asked before the model is: an answer that can be put nowhere is not bought. */
export function answerFolder(filled: string, allowedRoots: string[]): string {
  if (filled.includes("{{")) throw new Error(`files_to has a value this run does not carry: ${filled}`);
  const dir = resolve(filled);
  if (!allowedRoots.some((r) => inside(resolve(r), dir))) throw new Error(`files_to points outside what this cell may write: ${dir}`);
  let above = dir;
  while (!existsSync(above)) above = dirname(above);
  accessSync(above, constants.W_OK); // the disk has a say as well: in the jail most of it is read-only
  return dir;
}

/** Write the answer's file blocks under `dir`. Everything is checked before anything is written. */
export function writeAnswerFiles(answer: string, o: { dir: string; allowedRoots: string[] }): string[] {
  const { files } = parseFileBlocks(answer);
  if (files.length === 0) return [];
  const dir = answerFolder(o.dir, o.allowedRoots);
  if (files.length > MAX_FILES) throw new Error(`the answer holds too many files (${files.length}, at most ${MAX_FILES})`);
  const targets = files.map((f) => {
    if (!f.path || isAbsolute(f.path)) throw new Error(`a file in the answer has an absolute or empty path: ${f.path.slice(0, 80)}`);
    const target = resolve(dir, f.path);
    if (!inside(dir, target) || target === dir) throw new Error(`a file in the answer points outside its folder: ${f.path.slice(0, 80)}`);
    if (Buffer.byteLength(f.content) > MAX_BYTES) throw new Error(`a file in the answer is too large: ${f.path.slice(0, 80)}`);
    return { target, content: f.content };
  });
  for (const t of targets) {
    mkdirSync(dirname(t.target), { recursive: true });
    writeFileSync(t.target, t.content);
  }
  return targets.map((t) => t.target);
}
