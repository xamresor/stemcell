// The door for parcels from the machines of other firms (genome/partner-gateway).
//
// Whoever knocks is a stranger. A parcel is taken when it is signed with the key of a partner and meant for this machine;
// then it goes on the queue, and the door signs for it. "Signed for" means that it is here, and not that anybody agrees
// with it. The door runs no worker and reads nothing else, and what it answers to everybody is the owner's own card.
//
// It speaks A2A (a2a-protocol.org, version 1.0, HTTP with JSON) as far as one message with one answer goes: there are no
// tasks to ask about later. It answers this machine only: a server with https stands in front of it, under any path.
import type { Server } from "node:http";
import { low } from "../../cell/src/trust.js";
import { makeEnvelope } from "../../cell/src/envelope.js";
import { listen, openServer, readBody, send, sendText, shutDown } from "../../cell/src/http.js";
import type { AnyRegistry } from "../../cell/src/registry.js";
import { fanOut } from "../../cell/src/routing.js";
import type { ClockPort, DeliveryPort } from "@stem-cell/medium";
import { readBook } from "../../genome/partner-gateway/steps/book.js";
import { CARD, MEDIA_TYPE, RECEIPT, cardFor, nameFor, publicKeyOf, receiptFor, unpack, type Card } from "../../genome/partner-gateway/steps/parcel.js";
import { Shelf } from "../../genome/partner-gateway/steps/shelf.js";

export const GATEWAY = "partner-gateway";
export const DEFAULT_PARTNER_PORT = 8897;
/** What a parcel is, for somebody who has another program on the other side. */
const FORMAT = "https://github.com/xamresor/stemcell/blob/main/docs/PARTNERS.md";
const A2A_JSON = "application/a2a+json";
const MOST_A_MINUTE = 60;
/** More than this waiting means that nobody works here, and the partner keeps the parcel until somebody does. */
const MOST_WAITING = 200;

export interface Settings {
  me?: Partial<Omit<Card, "key">>;
  partners?: unknown;
}

export interface DoorOptions {
  secret: string;
  /** read anew for every parcel, so that a partner who was removed is a stranger at once */
  settings(): Settings;
  /** is the gateway on? The card is given out before that, too: somebody has to be the first to add the other */
  works(): boolean;
  /** out/cells/partner-gateway */
  cellOut: string;
  delivery: DeliveryPort;
  registry: AnyRegistry;
  clock: ClockPort;
  version: string;
  /** 0 lets the system pick, for tests */
  port?: number;
}

/** An error in the form of A2A, which is that of google.rpc. */
class Refusal extends Error {
  constructor(
    readonly code: number,
    readonly status: string,
    message: string,
  ) {
    super(message);
  }
}

type Message = { message?: { parts?: { text?: unknown; mediaType?: unknown }[] } } | null;
const read = (body: string): Message => {
  try {
    return JSON.parse(body) as Message;
  } catch {
    return null;
  }
};

/** The one part of the message that is a parcel. */
function parcelIn(body: string): string {
  const said = read(body)?.message?.parts;
  const parts = Array.isArray(said) ? said : [];
  const parcel = parts.find((p) => p?.mediaType === MEDIA_TYPE)?.text;
  if (typeof parcel === "string") return parcel;
  throw new Refusal(400, "INVALID_ARGUMENT", `this door takes signed parcels, a message with one part of the type ${MEDIA_TYPE}: ${FORMAT}`);
}

export async function servePartnerDoor(o: DoorOptions): Promise<{ port: number; server: Server; close: () => Promise<void> }> {
  const own = publicKeyOf(o.secret);
  const shelf = new Shelf(o.cellOut);
  const minute = new Map<string, { from: number; came: number }>();
  const now = (): string => new Date(o.clock.now()).toISOString();

  const tooMany = (name: string): boolean => {
    const last = minute.get(name);
    const m = last && o.clock.now() - last.from < 60_000 ? last : { from: o.clock.now(), came: 0 };
    minute.set(name, m);
    return ++m.came > MOST_A_MINUTE;
  };

  /** Takes it, or says why not. What comes back is our signature under it. */
  const take = (text: string): string => {
    if (!o.works() || o.delivery.depth(GATEWAY) >= MOST_WAITING) throw new Refusal(503, "UNAVAILABLE", "nobody takes parcels here at the moment. Please come again later");
    let parcel;
    try {
      parcel = unpack(text);
    } catch (e) {
      throw new Refusal(400, "INVALID_ARGUMENT", (e as Error).message);
    }
    const partner = [...readBook(o.settings().partners).values()].find((p) => p.key === parcel.from);
    if (!partner) throw new Refusal(403, "PERMISSION_DENIED", "this key is not in our book. Send your card to somebody here who knows you (stem-cell partner card), and compare the key with them on the telephone");
    if (tooMany(partner.name)) throw new Refusal(429, "RESOURCE_EXHAUSTED", "too many parcels in one minute. Please come again later");
    if (parcel.kind === CARD || parcel.kind === RECEIPT) throw new Refusal(400, "INVALID_ARGUMENT", `a ${parcel.kind} is not taken at the door`);
    if (parcel.to !== own) throw new Refusal(403, "PERMISSION_DENIED", "this parcel is meant for another machine. If ours has a new key, ask for the new card");
    const had = shelf.read(parcel.id);
    if (had && had.parcel !== text) throw new Refusal(409, "ALREADY_EXISTS", "another parcel with this name came before, and that one counts");
    if (had?.receipt) return had.receipt;
    const receipt = receiptFor(text, now(), o.secret);
    // the words are part of the key: a second parcel under the same name is not taken for the first one
    const env = makeEnvelope({ type: "task.partner.parcel_came", payload: { parcel: text, receipt }, source: "partner-door", idempotencyKey: `parcel:${parcel.id}:${nameFor(text)}`, trust: low(`partner:${partner.name}`), now: () => o.clock.now() });
    const { consumers } = fanOut(o.delivery, o.registry, "partner-door", env, { recordOutput: "if-new" });
    if (!consumers.length) throw new Refusal(503, "UNAVAILABLE", "nobody takes parcels here at the moment. Please come again later");
    return receipt;
  };

  const server = openServer(async (req, res, url) => {
    res.setHeader("x-content-type-options", "nosniff");
    const answer = (code: number, body: unknown): void => send(res, code, A2A_JSON, JSON.stringify(body));
    const at = (end: string): boolean => url.pathname.endsWith(end);
    const { me } = o.settings();
    if (req.method === "GET" && at("/card")) return me?.name ? send(res, 200, MEDIA_TYPE, cardFor({ ...me, name: me.name }, now(), o.secret)) : sendText(res, 404, "nobody has made a card here yet\n");
    if (req.method === "GET" && me?.name && me.url && at("/.well-known/agent-card.json")) return answer(200, agentCard({ ...me, name: me.name, url: me.url }, own, o.version));
    if (req.method === "GET") return sendText(res, 200, `A door for the machines of partners, and there is nothing to look at.\n${FORMAT}\n`);
    try {
      if (req.method !== "POST" || !at("/message:send")) throw new Refusal(404, "NOT_FOUND", "this door knows POST …/message:send and nothing else");
      const body = await readBody(req);
      if ("tooLarge" in body) throw new Refusal(413, "INVALID_ARGUMENT", "that is too large for a parcel");
      const receipt = take(parcelIn(body.text));
      answer(200, { message: { messageId: unpack(receipt).id, role: "ROLE_AGENT", parts: [{ text: receipt, mediaType: MEDIA_TYPE }] } });
    } catch (e) {
      // what went wrong inside is for the owner's log, and not for whoever knocks
      const no = e instanceof Refusal ? e : new Refusal(500, "INTERNAL", "something is wrong here. Please come again later");
      if (no !== e) console.error(`✗ the partners' door: ${(e as Error).message}`);
      answer(no.code, { error: { code: no.code, status: no.status, message: no.message } });
    }
  });
  const port = await listen(server, { port: o.port ?? DEFAULT_PARTNER_PORT });
  return { port, server, close: () => shutDown(server) };
}

/** Says to any program that speaks A2A what this is, and that nothing goes here without a parcel. */
const agentCard = (me: Omit<Card, "key"> & { url: string }, key: string, version: string): object => ({
  name: me.name,
  description: `Takes signed messages between firms (orders, invoices and the like) for ${me.name}.`,
  version,
  supportedInterfaces: [{ url: me.url, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
  capabilities: { streaming: false, pushNotifications: false, extensions: [{ uri: FORMAT, description: "Each message is one signed parcel, and the answer is a signed receipt", required: true, params: { key } }] },
  defaultInputModes: [MEDIA_TYPE],
  defaultOutputModes: [MEDIA_TYPE],
  skills: [{ id: "parcel", name: "Parcels from partners", description: "Takes a signed parcel from a partner that the owner has added", tags: ["order", "invoice", "b2b"] }],
});
