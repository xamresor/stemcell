// A parcel: a message from one firm's machine to another's, signed by the one and meant for the other.
//
// It is a JWS in its short form (RFC 7515, Ed25519): three pieces of base64 with dots between them. The signature is over
// the bytes that travel, so nobody has to agree on how JSON is written, and any library for such signatures can check it.
// It is an attachment in a mail and a part of an A2A message over HTTP. It is kept as it came, because with the other's
// receipt it is the proof of what was said.
//
// Signed with the body are whom it is for (an order to one mill cannot be handed on to another one), its name (sent
// twice, it counts once) and the time.
//
// The key pair is the machine's (cell/src/identity.ts). The few lines about it are here once more, because a worker does
// not import the shared part.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";

export interface Parcel {
  id: string;
  /** the key it is signed with */
  from: string;
  /** the key of whom it is for; "*" on a card, which is for everybody */
  to: string;
  at: string;
  /** what the body is: "order", "invoice" */
  kind: string;
  body: Record<string, unknown>;
  /** the parcel it is an answer to */
  answers?: string;
}

export const MEDIA_TYPE = "application/jose";
/** A door takes no more than 64 KB in one request. */
export const MAX_PARCEL = 60_000;
export const [CARD, RECEIPT, HELLO] = ["card", "receipt", "hello"] as const;
const ANYBODY = "*";

const HEADER = Buffer.from('{"alg":"EdDSA","typ":"stem-cell-parcel"}').toString("base64url");
const KEY = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[0-9a-f]{32}$/;
const AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const KIND = /^[a-z][a-z0-9_]{0,31}$/;
/** The body travels inside the organism under the name of its kind, next to these. */
const TAKEN: readonly string[] = ["to", "text", "subject", "address", "partner", "kind", "id", "at", "answers"];

export const isKind = (k: unknown): k is string => typeof k === "string" && KIND.test(k) && !TAKEN.includes(k);
export const isKey = (k: unknown): k is string => typeof k === "string" && KEY.test(k);
export const isId = (k: unknown): k is string => typeof k === "string" && ID.test(k);
const isTable = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const secretKey = (secret: string): KeyObject => {
  if (!KEY.test(secret)) throw new Error("STEM_CELL_KEY is not a key of this kind");
  return createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(secret, "base64url")]), format: "der", type: "pkcs8" });
};
export const publicKeyOf = (secret: string): string => createPublicKey(secretKey(secret)).export({ format: "jwk" }).x!;

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
/** Four groups that two people compare on the telephone. */
export const fingerprintOf = (key: string): string => sha256(Buffer.from(key, "base64url")).slice(0, 16).match(/.{4}/g)!.join("-");
/** The same cause gives the same name, so that a run that is repeated sends the same parcel. */
export const nameFor = (cause: string): string => sha256(cause).slice(0, 32);

export function pack(p: Omit<Parcel, "from">, secret: string): string {
  if (!isKind(p.kind)) throw new Error(`"${p.kind}" is no name for a kind of message: one word of small letters`);
  const said = `${HEADER}.${Buffer.from(JSON.stringify({ v: 1, ...p, from: publicKeyOf(secret) })).toString("base64url")}`;
  const parcel = `${said}.${sign(null, Buffer.from(said), secretKey(secret)).toString("base64url")}`;
  if (parcel.length > MAX_PARCEL) throw new Error(`this ${p.kind} is too large for a parcel: ${parcel.length} characters, and ${MAX_PARCEL} is the most`);
  unpack(parcel); // what the other side could not read does not leave
  return parcel;
}

/** One way to write it, so that the same parcel is always the same text. */
const bytesOf = (part: string): Buffer | undefined => {
  const b = Buffer.from(part, "base64url");
  return b.toString("base64url") === part ? b : undefined;
};

/** Reads it and checks the signature. Whose key that is, and whether it is for us, the caller has to know. */
export function unpack(text: string): Parcel {
  const parts = text.trim().split(".");
  const [body, signature] = [bytesOf(parts[1] ?? ""), bytesOf(parts[2] ?? "")];
  if (text.length > MAX_PARCEL || parts.length !== 3 || parts[0] !== HEADER || !body || !signature) throw new Error("this is no parcel of Stem Cell");
  let p: unknown;
  try {
    p = JSON.parse(body.toString("utf8"));
  } catch {
    p = undefined;
  }
  if (isTable(p) && typeof p.v === "number" && p.v > 1) throw new Error("this is a newer kind of parcel than this version of Stem Cell knows");
  const sound =
    isTable(p) && isId(p.id) && isKey(p.from) && (p.to === ANYBODY || isKey(p.to)) &&
    typeof p.at === "string" && AT.test(p.at) && isKind(p.kind) && isTable(p.body) && (p.answers === undefined || isId(p.answers));
  if (!sound) throw new Error("something is missing in this parcel");
  const { id, from, to, at, kind, body: said, answers } = p as unknown as Parcel;
  let signed = false;
  try {
    signed = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: from }, format: "jwk" }), signature);
  } catch {
    // 32 bytes that are no key
  }
  if (!signed) throw new Error("the signature is not of the key that this parcel names");
  return { id, from, to, at, kind, body: said, ...(answers !== undefined ? { answers } : {}) };
}

/** "We have it", signed: over the very text of the parcel, so that no other one can be meant. */
export const receiptFor = (text: string, at: string, secret: string): string => {
  const { id, from } = unpack(text);
  return pack({ id: nameFor(`receipt:${id}`), to: from, at, kind: RECEIPT, body: { sha256: sha256(text.trim()) }, answers: id }, secret);
};

export const isReceiptFor = (receipt: Parcel, sent: string): boolean => receipt.kind === RECEIPT && receipt.body.sha256 === sha256(sent.trim()) && receipt.answers === unpack(sent).id;

/** Who a firm is for its partners. It signs that itself: whoever has the key says where it is reached. */
export interface Card {
  key: string;
  name: string;
  mail?: string;
  url?: string;
}

/** Letters, digits and signs that a screen shows as they are. */
const SHOWN = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]{1,80}$/u;

export function cardFor(me: Omit<Card, "key">, at: string, secret: string): string {
  const { name, mail, url } = me;
  const text = pack({ id: nameFor(`card:${at}`), to: ANYBODY, at, kind: CARD, body: { name, ...(mail ? { mail } : {}), ...(url ? { url } : {}) } }, secret);
  readCard(text); // what nobody could read is not handed out
  return text;
}

export function readCard(text: string): Card {
  const { kind, body, from } = unpack(text);
  if (kind !== CARD) throw new Error(`this is no card, it is a parcel with the kind "${kind}"`);
  const { name, mail, url } = body;
  if (typeof name !== "string" || !SHOWN.test(name)) throw new Error("the card has no name that can be shown");
  if (mail !== undefined && !(typeof mail === "string" && /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(mail))) throw new Error("the mail address on this card is none");
  if (url !== undefined && !(typeof url === "string" && url.length <= 300 && /^https?:\/\/[^\s"<>?#]+$/.test(url))) throw new Error("the web address on this card is none");
  if (mail === undefined && url === undefined) throw new Error("the card says neither a mail address nor a web address, so nothing can be sent there");
  return { key: from, name, ...(mail !== undefined ? { mail } : {}), ...(url !== undefined ? { url: url.replace(/\/+$/, "") } : {}) };
}
