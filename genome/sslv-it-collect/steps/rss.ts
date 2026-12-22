// The pure half: RSS text in, listings out. No fs, no network, no clock — so the parser can be
// argued with in a test instead of trusted.
//
// The shape ss.lv actually serves (measured 2026-08-18):
//   <item><title><![CDATA[…]]></title><link>https://www.ss.lv/msg/lv/work/are-required/programmer/kbimg.html</link>
//          <pubDate>Fri, 14 Aug 2026 11:43:57 +0300</pubDate><description><![CDATA[<a …><img …></a> Kompānija: <b><b>SIA Ltt</b></b>…]]></description></item>
// The id is the last path segment of the link (`kbimg`): stable, unique, and it is what a person sees
// in the URL. Titles are TRUNCATED by the feed (they end in " ..."), which is exactly why triage must
// read the description too and never judge on a title alone.

/**
 * What the ss.lv description ACTUALLY carries, measured on the live feed 2026-08-18:
 * for many items it is only the vacancy's metadata («Kompānija: … Darba dienas: … Darba laiks: …
 * Apskatīt sludinājumu») and NOT the advert's text, while the title carries the text, truncated.
 * A `body` field that is present, well-formed and says nothing is worse than a missing one — it passes
 * every check. So the kind is stated, and a listing whose body is metadata-only is marked as needing
 * its page read before anybody judges it.
 */
export type BodyKind = "text" | "metadata-only";

export interface Listing {
  /** ss.lv's own id — the last path segment of the message URL */
  id: string;
  source: "ss.lv";
  feed: string;
  url: string;
  title: string;
  /** plain text, tags stripped: the body a human would read */
  body: string;
  /** the company, when the feed states one — ss.lv puts it in the description as «Kompānija:» */
  company: string;
  /** «Darba dienas» / «Darba laiks», when stated — data, not prose */
  schedule: string;
  bodyKind: BodyKind;
  publishedIso: string;
  /** filled by the enrich step from the listing page; empty until then */
  fullText: string;
}

const cdata = (s: string) => s.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();

function tag(block: string, name: string): string {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "i").exec(block);
  return m ? cdata(m[1]!.trim()) : "";
}

/** tags out, entities back, whitespace collapsed — the description carries markup we do not want */
export function textOf(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .trim();
}

function idOf(url: string): string {
  const m = /\/([^/]+)\.html?$/i.exec(url.trim());
  return m ? m[1]! : url.trim();
}

function scheduleOf(descHtml: string): string {
  const days = /Darba dienas:\s*(?:<b>)*\s*([^<\n]{1,60})/i.exec(descHtml);
  const hours = /Darba laiks:\s*(?:<b>)*\s*([^<\n]{1,60})/i.exec(descHtml);
  return [days?.[1]?.trim(), hours?.[1]?.trim()].filter(Boolean).join(" · ");
}

/**
 * Is this description the advert, or only its labels? The labels ss.lv emits are a closed set, so the
 * test is: strip them and see whether any prose is left.
 */
export function bodyKindOf(text: string): BodyKind {
  const stripped = text
    .replace(/Kompānija:[^\n]*/gi, "")
    .replace(/Darba dienas:[^\n]*/gi, "")
    .replace(/Darba laiks:[^\n]*/gi, "")
    .replace(/Apskatīt sludinājumu/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length >= 60 ? "text" : "metadata-only";
}

function companyOf(descHtml: string): string {
  const m = /Kompānija:\s*(?:<b>)*\s*([^<\n]{2,80})/i.exec(descHtml);
  return m ? m[1]!.trim() : "";
}

export class FeedUnreadable extends Error {}

/**
 * Parse one feed. Throws FeedUnreadable when the body is not empty but yields no items — the caller
 * turns that into a trouble code rather than into "nothing new today".
 */
export function parseFeed(feed: string, xml: string, opts: { max?: number } = {}): Listing[] {
  const body = xml ?? "";
  if (body.trim().length === 0) throw new FeedUnreadable(`${feed}: empty response`);
  if (!/<rss[\s>]|<channel[\s>]/i.test(body)) throw new FeedUnreadable(`${feed}: not an RSS document (${body.length} bytes)`);

  const blocks = body.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  if (blocks.length === 0) {
    // A real category CAN be empty, and ss.lv still sends a <channel> with a lastBuildDate. That case is
    // legitimate and quiet; a document with items we failed to recognise is not, and the difference is
    // whether the word "item" appears at all.
    if (/<item[\s>]/i.test(body)) throw new FeedUnreadable(`${feed}: has items the parser did not recognise`);
    return [];
  }

  // Since 2026-11-25 ss.lv writes an empty category as one blank <item></item>.
  if (blocks.every((block) => /^<item>\s*<\/item>$/i.test(block))) return [];

  const out: Listing[] = [];
  for (const block of blocks.slice(0, opts.max ?? 40)) {
    const url = tag(block, "link");
    if (!url) continue;
    const descHtml = tag(block, "description");
    const pub = tag(block, "pubDate");
    const parsed = pub ? Date.parse(pub) : NaN;
    const bodyText = textOf(descHtml);
    out.push({
      id: idOf(url),
      source: "ss.lv",
      feed,
      url,
      title: textOf(tag(block, "title")).replace(/\s*\.\.\.$/, ""),
      body: bodyText,
      company: companyOf(descHtml),
      schedule: scheduleOf(descHtml),
      bodyKind: bodyKindOf(bodyText),
      publishedIso: Number.isNaN(parsed) ? "" : new Date(parsed).toISOString(),
      fullText: "",
    });
  }
  if (out.length === 0) throw new FeedUnreadable(`${feed}: ${blocks.length} items, none with a link`);
  return out;
}

/** Deduplicate against what this instance has already announced, and inside one run. */
export function onlyNew(listings: Listing[], seen: Set<string>): Listing[] {
  const fresh: Listing[] = [];
  const within = new Set<string>();
  for (const l of listings) {
    if (seen.has(l.id) || within.has(l.id)) continue;
    within.add(l.id);
    fresh.push(l);
  }
  return fresh;
}
