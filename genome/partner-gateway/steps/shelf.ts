// Every parcel that has left or come, with the other side's signature under it: out/cells/partner-gateway/parcels/.
// The two together are the proof of who said what, so nothing here is thrown away by itself.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./json-file.js";
import { isId } from "./parcel.js";

export interface Kept {
  way: "out" | "in";
  /** their name in the book */
  partner: string;
  kind: string;
  at: string;
  /** as it travelled */
  parcel: string;
  /** "we have it", signed by whoever got it */
  receipt?: string;
  /** the story it belongs to on this machine */
  trace?: string;
  /** one that left: what a person reads in the mail, and who allowed it */
  letter?: { subject: string; text: string };
  approved?: unknown;
  /** one that came: what became of it, and which message brought that about */
  state?: "given" | "asked" | "left";
  by?: string;
}

export class Shelf {
  private readonly dir: string;
  constructor(cellOut: string) {
    this.dir = join(cellOut, "parcels");
  }

  private file(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  read(id: unknown): Kept | undefined {
    return isId(id) && existsSync(this.file(id)) ? readJson<Kept | undefined>(this.file(id), undefined) : undefined;
  }

  put(id: string, kept: Kept): Kept {
    writeJsonAtomic(this.file(id), kept);
    return kept;
  }

  /** the oldest first */
  all(): (Kept & { id: string })[] {
    if (!existsSync(this.dir)) return [];
    const ids = readdirSync(this.dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    return ids.flatMap((id) => { const k = this.read(id); return k ? [{ ...k, id }] : []; }).sort((a, b) => (a.at < b.at ? -1 : 1));
  }
}
