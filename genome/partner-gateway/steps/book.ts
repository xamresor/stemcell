// The partners of this machine: whose key counts here, where their machine is, and what of theirs the workers take.
import { isKey, isKind } from "./parcel.js";

export interface Partner {
  /** the owner's name for them, the same as in the courier's address book */
  name: string;
  /** what they call themselves */
  firm: string;
  key: string;
  mail?: string;
  /** the door of their machine; without one the parcels go by mail */
  url?: string;
  /** what goes to the workers without a question */
  takes: string[];
}

const FIELDS = ["key", "firm", "mail", "url", "takes"];
/** This machine, or one in the same house. Anywhere else the words would travel for everybody to read. */
const NEAR = /^(localhost|\[::1\]|127\.[\d.]+|10\.[\d.]+|192\.168\.[\d.]+|172\.(1[6-9]|2\d|3[01])\.[\d.]+|[^.:]+|.+\.(local|lan|internal|home\.arpa))$/;
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const isNearUrl = (url: string): boolean => NEAR.test(new URL(url).hostname);

/** Throws with the partner and what is wrong with the entry. */
export function readBook(raw: unknown): Map<string, Partner> {
  if (!isTable(raw ?? {})) throw new Error("partners must be a table: name → {key, mail or url, takes}");
  const book = new Map<string, Partner>();
  for (const [name, p] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const no = (why: string): Error => new Error(`partners.${name}: ${why}`);
    if (!isTable(p)) throw no("must be a table");
    const odd = Object.keys(p).find((k) => !FIELDS.includes(k));
    if (odd) throw no(`does not know "${odd}"`);
    const { key, firm, mail, url, takes = [] } = p;
    if (!isKey(key)) throw no("key is the public key of their machine, 43 characters: stem-cell partner add takes it from their card");
    const same = [...book.values()].find((x) => x.key === key);
    if (same) throw no(`has the same key as ${same.name}`);
    if (mail !== undefined && !(typeof mail === "string" && /^[^\s@]+@[^\s@]+$/.test(mail))) throw no("mail is one address");
    if (url !== undefined && !(typeof url === "string" && URL.canParse(url) && /^https?:$/.test(new URL(url).protocol))) throw no("url is the web address of their door");
    if (url !== undefined && url.startsWith("http:") && !isNearUrl(url)) throw no("over http everybody on the way could read it. Use https");
    if (mail === undefined && url === undefined) throw no("needs a mail address or the url of their door, or nothing can go there");
    if (!Array.isArray(takes) || !takes.every(isKind)) throw no('takes is a list of kinds, for example ["order"]');
    book.set(name, { name, firm: typeof firm === "string" ? firm : name, key, takes, ...(mail !== undefined ? { mail } : {}), ...(url !== undefined ? { url } : {}) });
  }
  return book;
}
