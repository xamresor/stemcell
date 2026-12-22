// The category listing, read as data. Measured on getapro.lv/job/index/13-internets-un-it-pakalpojumi
// (2026-10-28, anonymous GET, 200, 68 KB): the cards ARE in the server's HTML — the 2026-09-10 note «rendered
// by a script» was wrong, the links are only hidden. Each card is
//
//   <div class="job-list-item … anchor-encoded" data-href="<base64 of /job/details/<id>>"
//        data-name="<title>" data-id="<id>" data-price="0.00" data-brand="<city>" data-variant="<dd.mm.yyyy>">
//     <div class="cat-badge Approved">Atvērts</div> … <i class="bg-icon"><service></i> … <li class="price"><i>Līdz 70,00€</i>
//     <div class="job-list__content"><p><clipped text…></p>
//
// Nothing here interprets the words. A page that holds no card is not «no new jobs»: a category lists its old jobs
// too, so either the layout changed or this is a stub, a block page, a login. That is said out loud.

import { textOf } from "./page.js";

export class ListingUnreadable extends Error {}

export interface Card {
  id: string;
  url: string;
  title: string;
  snippet: string;
  service: string;
  city: string;
  /** the card's «Līdz 70,00€» / «No 200€» as printed, or "" */
  price: string;
  /** the card's date as ISO (midnight UTC of dd.mm.yyyy), or "" */
  publishedIso: string;
  /** `cat-badge <Status>` — `Approved` is an open job */
  status: string;
  category: string;
}

function attr(tag: string, name: string): string {
  return new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1]?.trim() ?? "";
}

function isoOfLv(d: string): string {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(d);
  return m ? `${m[3]}-${m[2]}-${m[1]}T00:00:00.000Z` : "";
}

export function parseListing(category: string, html: string, origin = "https://getapro.lv"): Card[] {
  const starts = [...html.matchAll(/<div class="job-list-item[^"]*"[^>]*>/g)];
  if (starts.length === 0) throw new ListingUnreadable(`${category}: ${html.length} bytes and no .job-list-item — the layout changed, or this is not the listing`);
  const cards: Card[] = [];
  for (const [i, s] of starts.entries()) {
    const tag = s[0];
    const body = html.slice(s.index! + tag.length, starts[i + 1]?.index ?? html.length);
    const id = attr(tag, "data-id");
    if (!/^\d+$/.test(id)) throw new ListingUnreadable(`${category}: a card without a numeric data-id — the listing layout changed`);
    let path = `/job/details/${id}`;
    try { path = Buffer.from(attr(tag, "data-href"), "base64").toString("utf8") || path; } catch { /* the id alone is enough */ }
    cards.push({
      id,
      url: `${origin}${path.startsWith("/") ? path : `/${path}`}`,
      title: textOf(attr(tag, "data-name")),
      snippet: textOf(/<div class="job-list__content">\s*<p>([\s\S]*?)<\/p>/.exec(body)?.[1] ?? ""),
      service: textOf(/class="bg-icon">([\s\S]*?)<\/i>/.exec(body)?.[1] ?? ""),
      city: textOf(attr(tag, "data-brand")),
      price: textOf(/<li class="price"><i>([\s\S]*?)<\/i>/.exec(body)?.[1] ?? ""),
      publishedIso: isoOfLv(attr(tag, "data-variant")),
      status: /cat-badge (\w+)/.exec(body)?.[1] ?? "",
      category,
    });
  }
  return cards;
}
