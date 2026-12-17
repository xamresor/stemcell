// step "remember" — keep what the wire said about decisions, so the ledger can show them beside the listing.
//
// A decision arrives as `task.human.decided` with the id the asker gave it — for the lead rails that is
// `letter-<listingId>`, and the payload names the option chosen, by whom and when. This store is a
// storefront's memory (R8): if it is lost, the page simply shows "решения нет" until the next decision
// arrives, and nothing downstream depends on it. A render run (serve.self) changes nothing here.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const storePath = (paths) => join(paths.cellOut, "decisions.json");

export function readStore(path) {
  if (!existsSync(path)) return {};
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The listing id a decision is about, or undefined when the decision is not one of the rails'. */
export const listingOf = (decisionId) => {
  const m = /^letter-(.+)$/.exec(String(decisionId ?? ""));
  return m ? m[1] : undefined;
};

export default async function remember(ctx) {
  const path = storePath(ctx.paths);
  const store = readStore(path);
  const notes = [];
  if (ctx.type === "task.human.decided") {
    const p = ctx.input ?? {};
    const id = String(p.id ?? "").trim();
    if (!id) {
      notes.push("a decided message without an id was ignored");
    } else {
      store[id] = {
        id,
        ...(p.chose !== undefined ? { chose: String(p.chose) } : {}),
        ...(p.decidedBy !== undefined ? { decidedBy: String(p.decidedBy) } : {}),
        ...(p.decidedAt !== undefined ? { decidedAt: String(p.decidedAt) } : {}),
        ...(p.title !== undefined ? { title: String(p.title) } : {}),
        ...(p.didInstead !== undefined ? { didInstead: String(p.didInstead) } : {}),
      };
      mkdirSync(ctx.paths.cellOut, { recursive: true });
      writeFileSync(path, JSON.stringify(store, null, 2));
      notes.push(`remembered ${id}: ${store[id].chose ?? "?"}`);
    }
  }
  return { output: { decisions: store, count: Object.keys(store).length, notes } };
}
