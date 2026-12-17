// The IMPURE half: read the qmd collection's health into a small state the landing renders.
// Read-only; the gate (not this) decides viability — here unknown is first-class.
import { health } from "./query.js";

export interface DocOptions {
  collection: string;
  kbRoot: string; // cwd qmd runs in — the knowledge-index repo (its .qmd holds the collection)
  healthTimeoutMs?: number;
}

export interface DocState {
  collection: string;
  exists: boolean;
  files?: number;
  updated?: string;
}

export async function gatherDocs(o: DocOptions): Promise<DocState> {
  const h = await health(o.collection, o.healthTimeoutMs ?? 8000, o.kbRoot);
  // absent is absent: an index that could not answer has no file count, and writing `undefined` into an
  // optional field is a different thing from leaving it out (exactOptionalPropertyTypes)
  return {
    collection: o.collection,
    exists: h.exists,
    ...(h.files !== undefined ? { files: h.files } : {}),
    ...(h.updated !== undefined ? { updated: h.updated } : {}),
  };
}
